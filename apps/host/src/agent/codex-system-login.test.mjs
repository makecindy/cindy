import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { HOST_TEST_SYSTEM_CODEX_AUTH_ENV, resolveHostSystemCodexAuthPath } from './codex-system-login.ts';

const TEST_TIMEOUT_MS = 120_000;

test('only an installed Host reconciles with the system Codex login', { timeout: TEST_TIMEOUT_MS }, () => {
  const fake = path.join(os.tmpdir(), 'isolated-home', '.codex', 'auth.json');
  assert.equal(resolveHostSystemCodexAuthPath({ packaged: true }, {}), path.join(os.homedir(), '.codex', 'auth.json'));
  assert.equal(resolveHostSystemCodexAuthPath({ packaged: true }, { [HOST_TEST_SYSTEM_CODEX_AUTH_ENV]: fake }), path.join(os.homedir(), '.codex', 'auth.json'));
  assert.equal(resolveHostSystemCodexAuthPath({ packaged: false }, {}), null);
  assert.equal(resolveHostSystemCodexAuthPath({ packaged: false }, { [HOST_TEST_SYSTEM_CODEX_AUTH_ENV]: '  ' }), null);
  assert.equal(resolveHostSystemCodexAuthPath({ packaged: false }, { [HOST_TEST_SYSTEM_CODEX_AUTH_ENV]: 'relative/auth.json' }), null);
  assert.equal(resolveHostSystemCodexAuthPath({ packaged: false }, { [HOST_TEST_SYSTEM_CODEX_AUTH_ENV]: fake }), fake);
  assert.equal(resolveHostSystemCodexAuthPath({}, {}), null);
  assert.equal(resolveHostSystemCodexAuthPath(undefined, {}), null);
});

import fs from 'node:fs';
import { configureHostOwner } from './claude-auth.mjs';
import { createCodexLocalCliAuth } from './runtime.ts';
import { createHostCodexSystemLogin } from './codex-system-login.ts';
import { hostCoordinatorDeps } from './coordinator-deps.ts';
import { commitHostCodexDisconnectBoundary, invalidateHostCodexLogin } from './codex-invalidation.ts';
import {
  CODEX_USER_DISCONNECT_REASON,
  writeInvalidatedSystemCodexAuthMarker,
  writeUnprovenCodexAuthSuppressionMarker,
} from '../../../desktop/src/main/maker-host/codex-auth-invalidation.ts';
import { createHostCodexCredentials } from './codex-credentials.ts';
import { createBridgeTokenReader, createHeldLoginRefusals, createHostBridgeLoginPorts, createHostEngineLoginPorts } from './codex-runtime.ts';
import { createAnthropicResponsesBridgeHost } from '../../../desktop/src/main/maker-host/anthropicResponsesBridgeHostCore.ts';
import { bindNativeProviderAuth, isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { currentCodexCredentialGeneration } from '../../../desktop/src/main/maker-host/codexCredentialRead.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const authJson = (token) => JSON.stringify({ account: { email: 'fixture@example.test' }, tokens: { access_token: token, account_id: 'workspace-a' } });

function isolatedProfile(t, ownerId) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-codex-system-login-')));
  t.after(() => { configureHostOwner({ userDataDir: root, ownerId: null }); fs.rmSync(root, { recursive: true, force: true }); });
  const profileDir = path.join(root, 'profile');
  configureHostOwner({ userDataDir: profileDir, ownerId });
  const codexHome = path.join(profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  return { root, profileDir, codexHome };
}

function sharedProfile(t, ownerId) {
  const { root, profileDir, codexHome } = isolatedProfile(t, ownerId);
  const systemAuth = path.join(root, 'fake-home', '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  fs.writeFileSync(systemAuth, authJson('system-token-1'), { mode: 0o600 });
  try {
    fs.symlinkSync(systemAuth, path.join(codexHome, 'auth.json'), 'file');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    fs.rmdirSync(codexHome);
    fs.symlinkSync(path.dirname(systemAuth), codexHome, 'junction');
    t.diagnostic('native file symlink unavailable; checking shared login through a real directory junction');
  }
  bindNativeProviderAuth('openai', { sharedSystem: true });
  const accounts = { isCodexAccountLoginActive: () => false, isCodexAccountProvider: () => false };
  const systemLogin = createHostCodexSystemLogin({ codexHome, systemAuthPath: systemAuth, loginActive: () => false });
  const auth = createCodexLocalCliAuth(null, undefined, codexHome, accounts, undefined, { systemLogin });
  const relogin = (token) => { fs.writeFileSync(`${systemAuth}.next`, authJson(token), { mode: 0o600 }); fs.renameSync(`${systemAuth}.next`, systemAuth); };
  return { profileDir, codexHome, systemAuth, auth, accounts, relogin };
}

test('after a system re-login the recovered login is usable on the Host, only marked', {
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  t = lifoCleanup(t);
  const p = sharedProfile(t, 'recovery-owner');
  const localAuth = path.join(p.codexHome, 'auth.json');
  const fileSymlink = fs.lstatSync(localAuth).isSymbolicLink();
  p.relogin('system-token-before-invalidation');
  assert.equal(fs.readFileSync(localAuth, 'utf8'), fs.readFileSync(p.systemAuth, 'utf8'),
    'the shared path follows atomic system-login replacement while still linked');
  await invalidateHostCodexLogin({ codexHome: p.codexHome, systemAuthPath: p.systemAuth, reason: 'token_revoked', hostBound: true,
    credentialGeneration: JSON.stringify(currentCodexCredentialGeneration(localAuth)) });
  assert.deepEqual(await p.auth.getState({ credentialMode: 'oauth-bearer' }),
    { authenticated: false, errorReason: 'token_revoked', credentialScope: 'system-shared' });
  assert.equal(fs.existsSync(localAuth), !fileSymlink,
    'invalidation removes only the local file link, not the shared directory entry');
  p.relogin('system-token-2');
  const state = await p.auth.getState({ credentialMode: 'oauth-bearer' });
  assert.equal(fs.readFileSync(localAuth, 'utf8'), fs.readFileSync(p.systemAuth, 'utf8'),
    'reconciliation restores access to the renewed system login');
  assert.equal(state.authenticated, true);
  assert.equal(state.authSource, 'oauth');
  assert.equal(state.recoveryRequiredReason, 'token_revoked');
  assert.equal(state.credentialScope, 'system-shared');
  assert.deepEqual(await p.auth.getAuthEnv({ credentialMode: 'oauth-bearer' }), { CODEX_HOME: p.codexHome });
  assert.equal(createHostCodexCredentials(p.profileDir, p.accounts).readAccessToken('openai'), 'system-token-2');
});

test('a successful Cindy login reconciles before its auth boundary; a failed one does not', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  for (const ok of [true, false]) {
    const p = isolatedProfile(t, `login-owner-${ok}`);
    const calls = [];
    const systemLogin = { systemAuthPath: null, reconcile: async () => { calls.push('reconcile'); }, reconcileAfterLogin: async () => { calls.push('after-login'); } };
    const accounts = { loginCodexAccount: async () => (ok ? { ok: true } : { ok: false, reason: 'login_failed' }),
      codexAccountState: () => ({ authenticated: ok }), cancelCodexAccountLogin() {} };
    const auth = createCodexLocalCliAuth(null, undefined, p.codexHome, accounts, undefined,
      { systemLogin, afterLogin: async () => { calls.push('boundary'); } });
    assert.deepEqual(await auth.triggerLogin(), ok
      ? { authenticated: true } : { authenticated: false, errorReason: 'login_failed' });
    assert.deepEqual(calls, ok ? ['after-login', 'boundary'] : [], `login ok=${ok}`);
  }
});

test('the subscription bridge reconciles before it reads the native token', { timeout: TEST_TIMEOUT_MS }, async () => {
  const calls = [];
  const read = createBridgeTokenReader({ check: () => calls.push('check'), systemLogin: { reconcile: async () => { calls.push('reconcile'); } },
    readAccessToken: id => { calls.push(`read:${id ?? 'openai'}`); return 'token'; } });
  assert.equal(await read(), 'token');
  assert.deepEqual(calls.splice(0), ['check', 'reconcile', 'check', 'read:openai']);
  await read('openai');
  assert.deepEqual(calls.splice(0), ['check', 'reconcile', 'check', 'read:openai']);
  await read('codex-account-2');
  assert.deepEqual(calls.splice(0), ['check', 'check', 'read:codex-account-2']);
});

test('while a desktop uses the profile, reading the Codex state does not reconcile, write or bind', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { root, profileDir, codexHome } = isolatedProfile(t, 'held-owner');
  const systemAuth = path.join(root, 'fake-home', '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  fs.writeFileSync(systemAuth, authJson('system-token-held'), { mode: 0o600 });
  let canLink = true;
  if (process.platform === 'win32') {
    const probe = path.join(codexHome, 'link-probe');
    try {
      fs.symlinkSync(systemAuth, probe, 'file');
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
      canLink = false;
    }
    if (canLink) fs.unlinkSync(probe);
  }
  const real = createHostCodexSystemLogin({ codexHome, systemAuthPath: systemAuth, loginActive: () => false });
  let reconciles = 0;
  const systemLogin = { ...real, reconcile: (...args) => { reconciles++; return real.reconcile(...args); } };
  let held = true;
  const auth = createCodexLocalCliAuth(null, undefined, codexHome, { isCodexAccountLoginActive: () => false, isCodexAccountProvider: () => false },
    undefined, { systemLogin, isProfileHeld: () => held });
  const snapshot = () => {
    const out = {};
    const walk = dir => { for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name); const stat = fs.lstatSync(file); const key = path.relative(profileDir, file);
      if (stat.isSymbolicLink()) out[key] = `link:${fs.readlinkSync(file)}`;
      else if (stat.isDirectory()) { out[key] = 'dir'; walk(file); }
      else out[key] = fs.readFileSync(file).toString('base64');
    } };
    walk(profileDir);
    return out;
  };
  const before = snapshot();
  const sharedLoginBefore = fs.readFileSync(systemAuth);
  await auth.getState();
  assert.deepEqual(fs.readFileSync(systemAuth), sharedLoginBefore);
  await auth.getState();
  assert.deepEqual(fs.readFileSync(systemAuth), sharedLoginBefore);
  assert.equal(reconciles, 0, 'no reconciliation while held');
  assert.deepEqual(snapshot(), before, 'nothing under the profile changed');
  assert.equal(isNativeProviderAuthBound('openai'), false, 'the login was not bound to the account');
  held = false;
  const state = await auth.getState();
  assert.equal(reconciles, 1);
  if (!canLink) {
    assert.equal(real.sharedAuthLinkUnavailable(), true);
    assert.equal(state.authenticated, false);
    assert.equal(isNativeProviderAuthBound('openai'), false);
    assert.deepEqual(snapshot(), before);
    return;
  }
  assert.notDeepEqual(snapshot(), before);
  assert.equal(isNativeProviderAuthBound('openai'), true);
  assert.equal(state.authenticated, true);
});

function bridgeFixture(t, ownerId) {
  const { root, profileDir, codexHome } = isolatedProfile(t, ownerId);
  const systemAuth = path.join(root, 'fake-home', '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  const accountHome = path.join(profileDir, 'codex-accounts', 'owner-hash', 'acct');
  fs.mkdirSync(accountHome, { recursive: true });
  const jwt = expSec => `h.${Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url')}.s`;
  const writeLogin = (home, token) => {
    const body = JSON.stringify({ tokens: { access_token: token, refresh_token: 'refresh-fixture', account_id: 'workspace-a' } });
    fs.writeFileSync(path.join(home, 'auth.json'), body, { mode: 0o600 });
    fs.writeFileSync(systemAuth, authJson('system-token-other'), { mode: 0o600 });
  };
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  const snapshot = () => {
    const out = {};
    const walk = dir => { for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name); const stat = fs.lstatSync(file); const key = path.relative(root, file);
      if (stat.isSymbolicLink()) out[key] = `link:${fs.readlinkSync(file)}`;
      else if (stat.isDirectory()) { out[key] = 'dir'; walk(file); }
      else out[key] = fs.readFileSync(file).toString('base64');
    } };
    walk(root);
    return out;
  };
  let held = true;
  const counts = { reconcile: 0, renew: 0, invalidateNative: [], invalidateAccount: [] };
  const accounts = { isCodexAccountLoginActive: () => false, isCodexAccountProvider: id => id === 'acct',
    codexAccountHome: id => (id === 'acct' ? accountHome : null), codexAccountState: () => ({ authenticated: true }),
    invalidateCodexAccount: async (...args) => { counts.invalidateAccount.push(args); } };
  const credentials = createHostCodexCredentials(profileDir, accounts);
  const real = createHostCodexSystemLogin({ codexHome, systemAuthPath: systemAuth, loginActive: () => false });
  const systemLogin = { ...real, reconcile: (...args) => { counts.reconcile++; return real.reconcile(...args); } };
  const invalidateNative = async (reason, context) => {
    counts.invalidateNative.push(reason);
    await invalidateHostCodexLogin({ codexHome, systemAuthPath: systemAuth, reason, ...context, isCodexAccountProvider: id => id === 'acct',
      hostBound: context !== undefined, loginInProgress: () => false, isCurrent: () => true });
  };
  const refusals = createHeldLoginRefusals(() => held);
  const ports = createHostBridgeLoginPorts({ check() {}, systemLogin, native: credentials, accounts, invalidateNative,
    isProfileHeld: () => held, refusals });
  const engine = createHostEngineLoginPorts({ native: credentials, accounts, invalidateNative, isProfileHeld: () => held, refusals });
  const codexAuth = createCodexLocalCliAuth(null, undefined, codexHome, accounts, undefined,
    { systemLogin, isProfileHeld: () => held, invalidate: engine.invalidate, assertNativeLoginUsable: engine.assertNativeLoginUsable });
  const bridge = createAnthropicResponsesBridgeHost({
    subscriptionRequestAllowsFast: () => false, isXaiSubscriptionProviderId: () => false, app: { getPath: () => profileDir },
    outboundFetch: async () => { counts.renew++; return new Response('{}', { status: 500 }); },
    getGrokAccessToken: async () => null, peekGrokAccessToken: () => null, invalidateXaiBridgeAuth: async () => false,
    chatgptAccountIdFromTokens: tokens => tokens?.account_id ?? null,
    ...ports,
    isOpenAiSubscriptionProviderId: id => id === 'openai' || id === 'acct', recordXaiRateLimitSnapshot: () => {},
  });
  const now = () => Math.floor(Date.now() / 1000);
  const login = (dir, token) => { writeLogin(dir, token); bridge.clearChatgptBridgeCredentialCache(); };
  return { codexHome, accountHome, jwt, writeLogin: login, snapshot, bridge, codexAuth, counts, now, setHeld: value => { held = value; },
    reject: (providerId, token) => bridge.invalidateChatgptBridgeAuth({ status: 401,
      body: '{"error":{"code":"token_revoked","message":"Your authentication token has been revoked."}}', failedAccessToken: token }, providerId) };
}

for (const [label, providerId, home] of [['the ChatGPT login', 'openai', 'codexHome'], ['an independently added Codex account', 'acct', 'accountHome']]) {
  test(`while a desktop uses the profile, the subscription bridge neither reconciles nor renews ${label}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    const f = bridgeFixture(t, `bridge-held-${providerId}`);
    const valid = f.jwt(f.now() + 3600);
    f.writeLogin(f[home], valid);
    let before = f.snapshot();
    assert.equal((await f.bridge.getChatgptBridgeAuth(providerId)).accessToken, valid);
    assert.deepEqual([f.counts.reconcile, f.counts.renew], [0, 0]);
    assert.deepEqual(f.snapshot(), before, 'no file under the profile or the system login changed');
    for (const exp of [f.now() - 60, f.now() + 60]) {
      f.writeLogin(f[home], f.jwt(exp));
      before = f.snapshot();
      await assert.rejects(f.bridge.getChatgptBridgeAuth(providerId),
        /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: the ChatGPT sign-in has expired, and it is not renewed while a Cindy desktop app/);
      assert.deepEqual([f.counts.reconcile, f.counts.renew], [0, 0]);
      assert.deepEqual(f.snapshot(), before);
    }
    f.setHeld(false);
    await f.bridge.getChatgptBridgeAuth(providerId).catch(() => {});
    assert.equal(f.counts.renew, 1);
    assert.equal(f.counts.reconcile > 0, providerId === 'openai');
  });

  test(`while a desktop uses the profile, an upstream rejection of ${label} writes nothing and is not retried`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    const f = bridgeFixture(t, `bridge-reject-${providerId}`);
    const token = f.jwt(f.now() + 3600);
    f.writeLogin(f[home], token);
    assert.equal((await f.bridge.getChatgptBridgeAuth(providerId)).accessToken, token);
    const before = f.snapshot();
    await f.reject(providerId, token);
    assert.deepEqual([f.counts.invalidateNative, f.counts.invalidateAccount], [[], []]);
    assert.deepEqual(f.snapshot(), before);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(f.bridge.getChatgptBridgeAuth(providerId),
        /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: OpenAI rejected this ChatGPT sign-in \(token_revoked\)/);
    }
    assert.deepEqual([f.counts.reconcile, f.counts.renew], [0, 0]);
    assert.deepEqual(f.snapshot(), before);
    f.setHeld(false);
    assert.equal((await f.bridge.getChatgptBridgeAuth(providerId)).accessToken, token);
    assert.equal(f.counts.reconcile > 0, providerId === 'openai');
    f.setHeld(true);
    assert.equal((await f.bridge.getChatgptBridgeAuth(providerId)).accessToken, token);
    f.setHeld(false);
    await f.reject(providerId, token);
    if (providerId === 'openai') assert.deepEqual(f.counts.invalidateNative, ['token_revoked']);
    else assert.deepEqual(f.counts.invalidateAccount, [['acct', 'token_revoked', token]]);
  });
}

test('while a desktop uses the profile, an engine-reported rejection writes nothing and the bridge and the engine share it', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = bridgeFixture(t, 'engine-reject');
  const token = f.jwt(f.now() + 3600);
  f.writeLogin(f.codexHome, token);
  const before = f.snapshot();
  await f.codexAuth.invalidate('token_revoked', { credentialAttribution: 'unproven' });
  assert.deepEqual(f.counts.invalidateNative, []);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(isNativeProviderAuthBound('openai'), true);
  const refusal = /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: OpenAI rejected this ChatGPT sign-in \(token_revoked\)/;
  await assert.rejects(f.bridge.getChatgptBridgeAuth('openai'), refusal);
  await assert.rejects(f.codexAuth.getAuthEnv({ credentialMode: 'oauth-bearer' }), refusal);
  assert.deepEqual([f.counts.reconcile, f.counts.renew], [0, 0]);
  assert.deepEqual(f.snapshot(), before);
  f.setHeld(false);
  await f.codexAuth.invalidate('token_revoked', { credentialAttribution: 'unproven' });
  assert.deepEqual(f.counts.invalidateNative, ['token_revoked']);
  assert.notDeepEqual(f.snapshot(), before);
});

test('while a desktop uses the profile, a bridge-reported rejection also stops a native Codex spawn, which does not reconcile', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = bridgeFixture(t, 'bridge-then-engine');
  const token = f.jwt(f.now() + 3600);
  f.writeLogin(f.codexHome, token);
  assert.deepEqual(await f.codexAuth.getAuthEnv({ credentialMode: 'oauth-bearer' }), { CODEX_HOME: f.codexHome });
  assert.equal(f.counts.reconcile, 0);
  await f.bridge.getChatgptBridgeAuth('openai');
  const before = f.snapshot();
  await f.reject('openai', token);
  await assert.rejects(f.codexAuth.getAuthEnv({ credentialMode: 'oauth-bearer' }),
    /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: OpenAI rejected this ChatGPT sign-in \(token_revoked\)/);
  assert.deepEqual([f.counts.reconcile, f.counts.invalidateNative], [0, []]);
  assert.deepEqual(f.snapshot(), before);
  f.setHeld(false);
  assert.deepEqual(await f.codexAuth.getAuthEnv({ credentialMode: 'oauth-bearer' }), { CODEX_HOME: f.codexHome });
  assert.ok(f.counts.reconcile > 0);
});

import fsp from 'node:fs/promises';

test('Codex reconciliation that loses profile access during the account read leaves the link and binding alone', async t => {
  const { root, codexHome } = isolatedProfile(t, 'reconcile-race-owner');
  const systemAuth = path.join(root, 'system-auth.json');
  fs.writeFileSync(systemAuth, authJson('fixture-token'));
  const readStarted = Promise.withResolvers();
  const continueRead = Promise.withResolvers();
  let held = false;
  const read = fsp.readFile;
  const mockedRead = t.mock.method(fsp, 'readFile', async (file, ...args) => {
    if (file === systemAuth && !held) {
      readStarted.resolve();
      await continueRead.promise;
    }
    return read(file, ...args);
  });
  const systemLogin = createHostCodexSystemLogin({
    codexHome, systemAuthPath: systemAuth, loginActive: () => false, isProfileHeld: () => held,
  });
  const auth = createCodexLocalCliAuth(null, undefined, codexHome, {
    isCodexAccountLoginActive: () => false, isCodexAccountProvider: () => false,
  }, undefined, { systemLogin, isProfileHeld: () => held });
  const state = auth.getState();
  await Promise.race([readStarted.promise, state]);
  held = true;
  continueRead.resolve();
  await state;
  mockedRead.mock.restore();
  assert.deepEqual(fs.readdirSync(codexHome), []);
  assert.equal(isNativeProviderAuthBound('openai'), false);
});

import { createHostProviderConfig } from './provider-config.ts';
import { createHostModelAccess } from './model-access.ts';
import { createHostCodexRuntime } from './codex-runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostOutbound } from '../outbound.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostGroupStorage } from '../assembly/provider-group-storage.ts';
import { createXaiAuthInvalidationHost } from '../../../desktop/src/main/maker-host/xaiAuthInvalidationCore.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';

async function productionRuntime(t, ownerId, sharedLogin = false) {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-host-held-runtime-')));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const savedEnv = { ...process.env };
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]; Object.assign(process.env, savedEnv); });
  process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
  const fixtureHome = process.env.HOME;
  t.mock.method(os, 'homedir', () => fixtureHome);
  await fsp.mkdir(fixtureHome);
  for (const key of ['XDT_OFFICIAL_SHARED_PROFILE', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'XDT_CODEX_API_KEY', 'ANTHROPIC_API_KEY', HOST_TEST_SYSTEM_CODEX_AUTH_ENV]) delete process.env[key];
  const systemAuth = path.join(fixtureHome, '.codex', 'auth.json');
  if (sharedLogin) process.env[HOST_TEST_SYSTEM_CODEX_AUTH_ENV] = systemAuth;
  const outbound = [];
  t.mock.method(hostOutbound, 'outboundFetch', async url => { outbound.push(String(url)); return new Response('{}', { status: 500 }); });
  const profile = path.join(root, 'profile');
  await fsp.mkdir(path.join(profile, 'codex-home'), { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  t.after(async () => { clearCurrentDbClient(database); await database.dispose(); });
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 5)) });
  let held = true;
  let modelAccess;
  const config = createHostProviderConfig({ profileDir: profile, ownerId, credentials, getCodexBinary: () => null, isProfileHeld: () => held,
    gatewayConnected: () => Boolean(modelAccess?.gateway.credential), openExternal: async () => { throw new Error('Unexpected browser request'); } });
  t.after(() => config.close());
  modelAccess = createHostModelAccess({ ownerId, region: 'global', readKey: () => config.builtinStore.get('xd'),
    writeKey: value => config.builtinStore.set('xd', value), request: async () => ({ endpoint: 'http://127.0.0.1:9', apiKey: 'synthetic-gateway-key' }),
    onKeyChanged: () => {}, publish: () => {}, isProfileHeld: () => false, profileHoldGeneration: () => 0 });
  await modelAccess.start();
  t.after(() => modelAccess.close());
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: config.remoteBridgeToken });
  t.after(() => mcp.close());
  const runtime = createHostCodexRuntime({ profileDir: profile, binaryPath: () => path.join(root, 'no-codex-binary'), config, modelAccess, mcp,
    groupStorage: createHostGroupStorage(() => null), publish: () => {},
    isProfileHeld: () => held });
  t.after(() => runtime.close());
  const snapshot = () => {
    const out = {};
    const walk = dir => { for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name); const stat = fs.lstatSync(file); const key = path.relative(profile, file);
      if (stat.isSymbolicLink()) out[key] = `link:${fs.readlinkSync(file)}`;
      else if (stat.isDirectory()) { out[key] = 'dir'; walk(file); }
      else if (!/\.(db|sqlite)(-wal|-shm|-journal)?$/.test(name)) out[key] = fs.readFileSync(file).toString('base64');
    } };
    walk(profile);
    return out;
  };
  const jwt = expSec => `h.${Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url')}.s`;
  return { profile, systemAuth, config, runtime, snapshot, jwt, outbound, setHeld: value => { held = value; } };
}

test('one production Codex runtime: the engine and the bridge see each other\'s rejection while held', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await productionRuntime(t, 'held-runtime-owner');
  const token = f.jwt(Math.floor(Date.now() / 1000) + 3600);
  const writeLogin = value => fs.writeFileSync(path.join(f.profile, 'codex-home', 'auth.json'),
    JSON.stringify({ tokens: { access_token: value, refresh_token: 'refresh-fixture', account_id: 'workspace-a' } }), { mode: 0o600 });
  writeLogin(token);
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  const bridge = f.runtime.subscriptions.bridge;
  const refusal = /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: OpenAI rejected this ChatGPT sign-in \(token_revoked\)/;
  assert.equal((await bridge.getChatgptBridgeAuth('openai')).accessToken, token);
  const before = f.snapshot();
  await f.runtime.invalidateNative('token_revoked', { credentialAttribution: 'unproven' });
  bridge.clearChatgptBridgeCredentialCache();
  await assert.rejects(bridge.getChatgptBridgeAuth('openai'), refusal);
  assert.throws(() => f.runtime.assertNativeLoginUsable(), refusal);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(isNativeProviderAuthBound('openai'), true);
  f.setHeld(false);
  f.runtime.assertNativeLoginUsable();
  f.setHeld(true);
  const next = f.jwt(Math.floor(Date.now() / 1000) + 3600) + 'b';
  writeLogin(next);
  bridge.clearChatgptBridgeCredentialCache();
  assert.equal((await bridge.getChatgptBridgeAuth('openai')).accessToken, next);
  await bridge.invalidateChatgptBridgeAuth({ status: 401,
    body: '{"error":{"code":"token_revoked","message":"Your authentication token has been revoked."}}', failedAccessToken: next }, 'openai');
  assert.throws(() => f.runtime.assertNativeLoginUsable(), refusal);
  assert.equal(isNativeProviderAuthBound('openai'), true);
  assert.deepEqual(f.outbound, [], 'nothing left this test');
});

test('while a desktop uses the profile, the xAI login is neither renewed nor signed out', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await productionRuntime(t, 'held-xai-owner');
  const grok = f.config.grok;
  const writeLogin = (access, expiresAt) => {
    assert.equal(f.config.builtinStore.set('xai', JSON.stringify({ access_token: access, refresh_token: 'xai-refresh-fixture', expires_at: expiresAt })), true);
    grok.resetGrokOAuthMemoryCache();
  };
  bindNativeProviderAuth('xai', { instanceIsolated: true });
  writeLogin('xai-token-valid', Date.now() + 3_600_000);
  let before = f.snapshot();
  assert.equal(await grok.getGrokAccessToken(), 'xai-token-valid');
  writeLogin('xai-token-expiring', Date.now() + 60_000);
  before = f.snapshot();
  await assert.rejects(grok.getGrokAccessToken(),
    /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: the SuperGrok sign-in has expired, and it is not renewed while a Cindy desktop app/);
  assert.deepEqual(f.outbound, []);
  assert.deepEqual(f.snapshot(), before);
  writeLogin('xai-token-rejected', Date.now() + 3_600_000);
  before = f.snapshot();
  const xai = createXaiAuthInvalidationHost(grok);
  await xai.invalidateXaiBridgeAuth({ status: 403, body: 'unauthenticated: bad-credentials', failedAccessToken: 'xai-token-rejected' });
  assert.deepEqual(f.outbound, []);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(isNativeProviderAuthBound('xai'), true);
  await assert.rejects(grok.getGrokAccessToken(), /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: xAI rejected this SuperGrok sign-in/);
  f.setHeld(false);
  assert.equal(await grok.getGrokAccessToken(), 'xai-token-rejected');
  await xai.invalidateXaiBridgeAuth({ status: 403, body: 'unauthenticated: bad-credentials', failedAccessToken: 'xai-token-rejected' });
  assert.equal(f.outbound.length, 1);
});

test('while a desktop uses the profile, a custom provider OAuth sign-in is not renewed', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await productionRuntime(t, 'held-oauth-owner');
  const descriptor = { tokenUrl: 'https://oauth.example.test/token', clientId: 'fixture-client' };
  const writeLogin = (id, expiresAt) => assert.equal(f.config.recipeSecretIo.write(id,
    JSON.stringify({ access_token: `${id}-access`, refresh_token: `${id}-refresh`, expires_at: expiresAt })), true);
  writeLogin('cprov-expiring', Date.now() + 60_000);
  let before = f.snapshot();
  assert.equal(await f.config.oauth.readGenericOAuthAccessToken('cprov-expiring', descriptor), 'cprov-expiring-access');
  assert.deepEqual(f.outbound, []);
  assert.deepEqual(f.snapshot(), before);
  writeLogin('cprov-expired', Date.now() - 1_000);
  before = f.snapshot();
  await assert.rejects(f.config.oauth.readGenericOAuthAccessToken('cprov-expired', descriptor), /provider_oauth_refresh_failed/);
  assert.deepEqual(f.outbound, []);
  assert.deepEqual(f.snapshot(), before);
  f.setHeld(false);
  writeLogin('cprov-released', Date.now() + 60_000);
  await f.config.oauth.readGenericOAuthAccessToken('cprov-released', descriptor);
  assert.deepEqual(f.outbound, ['https://oauth.example.test/token']);
});

test('while a desktop uses the profile, the Xiaoyuzhou recipe reads no secret and sends nothing; Spotify is unaffected', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await productionRuntime(t, 'held-recipe-owner');
  const { withRecipeHost, readSecretJSON } = await import('../../../../packages/opencli-vendor/cindy/host.ts');
  const { requestXiaoyuzhouJson } = await import('../../../../packages/opencli-vendor/clis/xiaoyuzhou/auth.js');
  const io = f.config.recipeSecretIo;
  const secrets = { read: key => io.readStrict(`browser-recipe-${key}`), write: (key, value) => io.write(`browser-recipe-${key}`, value) };
  assert.equal(io.write('browser-recipe-xiaoyuzhou', JSON.stringify({ access_token: 'xyz-access', refresh_token: 'xyz-refresh', expires_at: Date.now() - 1_000 })), true);
  assert.equal(io.write('browser-recipe-spotify', JSON.stringify({ access_token: 'sp-access', refresh_token: 'sp-refresh', expires_at: Date.now() + 3_600_000 })), true);
  const sent = [];
  const fetchImpl = async url => { sent.push(String(url)); return new Response(JSON.stringify({ success: false }), { status: 500 }); };
  const before = f.snapshot();
  await assert.rejects(withRecipeHost(secrets, () => requestXiaoyuzhouJson('/v1/profile', {}, fetchImpl)),
    /^Error: HOST_PROFILE_IN_USE_BY_DESKTOP: this browser recipe sign-in, whose renewal replaces its refresh token, is not used while a Cindy desktop app/);
  assert.deepEqual(sent, [], 'no renewal and no request left');
  assert.deepEqual(f.snapshot(), before);
  assert.equal((await withRecipeHost(secrets, async () => readSecretJSON('spotify'))).access_token, 'sp-access');
  f.setHeld(false);
  await assert.rejects(withRecipeHost(secrets, () => requestXiaoyuzhouJson('/v1/profile', {}, fetchImpl)));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /xiaoyuzhou/i);
  assert.equal((await withRecipeHost(secrets, async () => readSecretJSON('spotify'))).access_token, 'sp-access');
});

test('suppressed reconcile and explicit logout detach a legacy hardlink only when unheld and attributed', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { root } = isolatedProfile(t, 'legacy-hardlink-owner');
  const systemAuth = path.join(root, 'fake-home', '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  const bytes = authJson('system-token-legacy');
  fs.writeFileSync(systemAuth, bytes, { mode: 0o600 });
  const systemBefore = fs.statSync(systemAuth, { bigint: true });

  const makeCase = (name, heldRef) => {
    const profileDir = path.join(root, `profile-${name}`);
    configureHostOwner({ userDataDir: profileDir, ownerId: 'legacy-hardlink-owner' });
    const codexHome = path.join(profileDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const localAuth = path.join(codexHome, 'auth.json');
    fs.linkSync(systemAuth, localAuth);
    const accounts = {
      isCodexAccountLoginActive: () => false,
      isCodexAccountProvider: () => false,
      cancelCodexAccountLogin() {},
      retireCodexAccount: async () => {},
    };
    const systemLogin = createHostCodexSystemLogin({
      codexHome,
      systemAuthPath: systemAuth,
      loginActive: () => false,
      isProfileHeld: () => heldRef.held,
    });
    const auth = createCodexLocalCliAuth(null, undefined, codexHome, accounts, undefined, {
      systemLogin,
      isProfileHeld: () => heldRef.held,
    });
    return { codexHome, localAuth, auth };
  };

  const heldDisconnect = { held: true };
  const disc = makeCase('disconnected', heldDisconnect);
  commitHostCodexDisconnectBoundary(disc.codexHome, systemAuth);
  assert.equal(fs.statSync(systemAuth, { bigint: true }).nlink, 2n);
  await disc.auth.getState({ credentialMode: 'oauth-bearer' });
  assert.equal(fs.existsSync(disc.localAuth), true, 'held read must not modify shared profile');
  assert.equal(fs.statSync(systemAuth, { bigint: true }).nlink, 2n);
  heldDisconnect.held = false;
  assert.deepEqual(await disc.auth.getState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false,
    errorReason: 'user_disconnected',
  });
  assert.equal(fs.existsSync(disc.localAuth), false);
  assert.equal(fs.statSync(systemAuth, { bigint: true }).nlink, 1n);

  const heldInvalidated = { held: true };
  const inv = makeCase('invalidated', heldInvalidated);
  assert.equal(
    writeInvalidatedSystemCodexAuthMarker(inv.codexHome, systemAuth, 'token_revoked', inv.localAuth, 'system-shared', 'legacy-hardlink-owner'),
    true,
  );
  await inv.auth.getState({ credentialMode: 'oauth-bearer' });
  assert.equal(fs.existsSync(inv.localAuth), true);
  heldInvalidated.held = false;
  assert.deepEqual(await inv.auth.getState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false,
    errorReason: 'token_revoked',
    credentialScope: 'system-shared',
  });
  assert.equal(fs.existsSync(inv.localAuth), false);
  assert.equal(fs.statSync(systemAuth, { bigint: true }).nlink, 1n);

  const unheld = { held: false };
  const unproven = makeCase('unproven', unheld);
  assert.equal(
    writeUnprovenCodexAuthSuppressionMarker(unproven.codexHome, systemAuth, unproven.localAuth, 'token_revoked', 'system-shared', 'legacy-hardlink-owner'),
    true,
  );
  await unproven.auth.getState({ credentialMode: 'oauth-bearer' });
  assert.equal(fs.existsSync(unproven.localAuth), true);
  fs.unlinkSync(unproven.localAuth);
  assert.equal(fs.statSync(systemAuth, { bigint: true }).nlink, 1n);

  const logoutCase = makeCase('logout', unheld);
  assert.equal(fs.statSync(systemAuth, { bigint: true }).nlink, 2n);
  await logoutCase.auth.logout();
  assert.equal(fs.existsSync(logoutCase.localAuth), false);
  const systemAfter = fs.statSync(systemAuth, { bigint: true });
  assert.equal(systemAfter.nlink, 1n);
  assert.equal(systemAfter.ino, systemBefore.ino);
  assert.equal(systemAfter.mtimeNs, systemBefore.mtimeNs);
  assert.equal(fs.readFileSync(systemAuth, 'utf8'), bytes);
});

test('Windows symlink EPERM backoff suppresses background getState while retrySharedLink bypasses once', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { root, profileDir } = isolatedProfile(t, 'win-backoff-retry-owner');
  const systemAuth = path.join(root, 'fake-home', '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  const bytes = authJson('system-token-win-retry');
  fs.writeFileSync(systemAuth, bytes, { mode: 0o600 });
  const codexHome = path.join(profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });

  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const origSymlink = fs.promises.symlink;
  let symlinkAttempts = 0;
  let denySymlink = true;
  Object.defineProperty(process, 'platform', { ...origPlatform, value: 'win32' });
  fs.promises.symlink = async (target, linkPath, type) => {
    if (denySymlink || String(linkPath).includes('.linktmp')) {
      symlinkAttempts += 1;
    }
    if (denySymlink) {
      throw Object.assign(new Error('EPERM: symlink denied'), { code: 'EPERM', syscall: 'symlink' });
    }
    try {
      await origSymlink(target, linkPath, type);
    } catch (error) {
      if (error?.code !== 'EPERM') throw error;
      fs.linkSync(systemAuth, String(linkPath));
    }
  };
  t.after(() => {
    fs.promises.symlink = origSymlink;
    Object.defineProperty(process, 'platform', origPlatform);
  });

  const systemLogin = createHostCodexSystemLogin({
    codexHome,
    systemAuthPath: systemAuth,
    loginActive: () => false,
  });
  const auth = createCodexLocalCliAuth(null, undefined, codexHome, undefined, undefined, { systemLogin });

  assert.deepEqual(await auth.getState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false,
    errorReason: 'codex_shared_auth_link_unavailable',
  });
  assert.equal(symlinkAttempts, 1);

  assert.deepEqual(await auth.getState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false,
    errorReason: 'codex_shared_auth_link_unavailable',
  });
  assert.equal(symlinkAttempts, 1);

  assert.deepEqual(await auth.getState({ credentialMode: 'oauth-bearer', retrySharedLink: true }), {
    authenticated: false,
    errorReason: 'codex_shared_auth_link_unavailable',
  });
  assert.equal(symlinkAttempts, 2);

  assert.deepEqual(await auth.getState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false,
    errorReason: 'codex_shared_auth_link_unavailable',
  });
  assert.equal(symlinkAttempts, 2);

  denySymlink = false;
  const recovered = await auth.getState({ credentialMode: 'oauth-bearer', retrySharedLink: true });
  assert.equal(symlinkAttempts, 3);
  assert.equal(recovered.authenticated, true);
  assert.equal(recovered.authSource, 'oauth');
  assert.equal(recovered.credentialScope, 'system-shared');
  assert.equal(fs.readFileSync(systemAuth, 'utf8'), bytes);
});

test('hostCoordinatorDeps wires retryCodexSharedAuthLink and publishes OAuth recovery state', { timeout: TEST_TIMEOUT_MS }, async () => {
  const calls = [];
  const published = [];
  const deps = hostCoordinatorDeps({
    deps: {
      getMaker: () => ({
        getSession: () => undefined,
        async getAgentAuthState(agentKind, options) {
          calls.push([agentKind, options]);
          return { authenticated: true, authSource: 'oauth', credentialScope: 'system-shared' };
        },
      }),
      readSession: async () => ({}),
    },
    executor: {
      send: async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true }),
      steer: async () => {},
      abort: async () => {},
      closeRuntime: async () => {},
      isRunning: () => false,
      isSettling: () => false,
      reconcileIdle: () => false,
      beforeDispatchUserTurn: async () => {},
      onUndispatchedUserTurn: () => {},
      persistTerminalSendError: () => {},
      autoResumeHistory: () => ({ getLastAssistantTranscriptUuid: () => undefined }),
      onPersistedSendRejected: () => {},
    },
    coordinator: () => ({}),
    scheduleBridge: () => ({
      onPersistedSendRejected: () => {},
      recoverySourceClientId: () => undefined,
      modelFallbackAllowed: () => false,
      rejectStartup: () => {},
    }),
    assertCurrent: () => {},
    mayStartQueuedDispatch: () => true,
    noteAborting: () => {},
    publish: () => {},
    publishAuthStateChanged: payload => published.push(payload),
    persist: async () => {},
    flushed: async () => {},
    loadQueueSnapshot: async () => [],
    restoreQueueAttachments: async () => {},
    sealDiscardedInput: () => {},
    afterSnapshot: () => {},
    attachmentOwnership: {},
    acceptedCallbacks: { run: async () => {}, settle: async () => {}, rollback: async () => {} },
    schedulePreparations: new Map(),
    scheduleDiscardWatchers: new Map(),
    autoResume: {
      createUserMessage: async () => ({}),
      resetForExplicitStop: () => {},
      settleUndispatchedInterruptedAutoResume: () => {},
      autoResumeBookkeeping: {
        markReplacementDispatching: () => {},
        rollbackReplacementPreview: () => {},
        stashSuppressedError: () => {},
        surfaceSuppressedErrorForRetry: () => {},
        flushSuppressedErrorForRetry: () => {},
      },
    },
    rollover: () => null,
    noteQuietArchiveUserAction: () => {},
    takeQuietHandoff: () => undefined,
  });

  await deps.retryCodexSharedAuthLink?.();
  assert.deepEqual(calls, [['codex', { retrySharedLink: true }]]);
  assert.deepEqual(published, [{
    agentKind: 'codex',
    authenticated: true,
    authSource: 'oauth',
    credentialScope: 'system-shared',
  }]);
});

import { execFileSync } from 'node:child_process';
import { resolveWindowsAclPrincipal } from '../../../desktop/src/main/maker-host/codex-auth-link.ts';
import { initLogger, flushMainLogSync, getCurrentMainLogPath } from '../../../desktop/src/main/logger.ts';
import { createCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { parseCodexAccountIdentity } from '../../../desktop/src/main/maker-host/codex-account-auth.ts';

const RENEWED_LOGINS = {
  default: 'the default account', shared: 'the default account linked to the system login', added: 'an added account',
};
const STAGED_LOGIN = /^\.cindy-.*\.tmp$/;
const WINDOWS = process.platform === 'win32';

async function renewableLogin(t, kind) {
  const f = await productionRuntime(t, `renewal-${kind}-owner`, kind === 'shared');
  const providerId = kind === 'added' ? 'second-chatgpt' : 'openai';
  if (kind === 'added') {
    await createCustomProvider({ id: providerId, name: 'Fixture', auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: 'fixture-model', name: 'Fixture' }] } } });
    await f.config.list();
  }
  const home = kind === 'added' ? f.config.codexAccounts.codexAccountHome(providerId) : path.join(f.profile, 'codex-home');
  const authPath = path.join(home, 'auth.json');
  const file = kind === 'shared' ? f.systemAuth : authPath;
  const claims = Buffer.from(JSON.stringify({ sub: 'subject', email: 'fixture@example.test' })).toString('base64url');
  const accessToken = (name, seconds) => `${f.jwt(Math.floor(Date.now() / 1000) + seconds)}-${name}`;
  const login = (name, seconds = 3600) => JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: accessToken(name, seconds),
    refresh_token: `rt-${name}`, id_token: `h.${claims}.s`, account_id: 'workspace-a' } });
  const writeFile = fs.writeFileSync;
  const signInAt = (at, name, seconds) => writeFile(at, login(name, seconds), { mode: 0o600 });
  const signIn = (name, seconds) => signInAt(file, name, seconds);
  for (const dir of [home, path.dirname(file)]) fs.mkdirSync(dir, { recursive: true });
  signIn('old', -60);
  if (kind === 'shared') fs.symlinkSync(file, authPath, 'file');
  if (kind === 'added') fs.writeFileSync(path.join(home, 'account.json'), JSON.stringify(parseCodexAccountIdentity(login('old'))));
  else bindNativeProviderAuth('openai', kind === 'shared' ? { sharedSystem: true } : { instanceIsolated: true });
  f.setHeld(false);
  const renewals = [];
  const onReply = { run() {} };
  hostOutbound.outboundFetch.mock.mockImplementation(async (_url, init) => {
    renewals.push(new URLSearchParams(init.body).get('refresh_token'));
    onReply.run();
    return Response.json({ access_token: accessToken('new', 3600), refresh_token: 'rt-new' });
  });
  const nameOf = raw => { try { return JSON.parse(raw).tokens.refresh_token; } catch { return `incomplete (${raw.length} bytes)`; } };
  return { ...f, home, authPath, file, signIn, signInAt, renewals, onReply, nameOf,
    saved: (at = file) => (fs.existsSync(at) ? nameOf(fs.readFileSync(at, 'utf8')) : 'no file'),
    staged: () => fs.readdirSync(path.dirname(file)).filter(name => STAGED_LOGIN.test(name)),
    async renew() {
      const { accessToken: used } = await f.runtime.subscriptions.bridge.getChatgptBridgeAuth(providerId);
      return used.split('-').at(-1);
    },
    beforeWrite(action) {
      let pending = true;
      const once = () => { if (pending) { pending = false; action(); } };
      onReply.run = () => {
        const { fsyncSync } = fs;
        const { writeFile: writeAsync } = fsp;
        t.mock.method(fs, 'fsyncSync', fd => { fsyncSync(fd); once(); });
        t.mock.method(fsp, 'writeFile', (...args) => { if (args[0] === authPath) once(); return writeAsync(...args); });
        if (WINDOWS) this.whenOpenedInPlace(once);
      };
    },
    whenOpenedInPlace(before, after = () => {}) {
      const { openSync } = fs;
      t.mock.method(fs, 'openSync', (target, flags, ...rest) => {
        const inPlace = target === authPath && flags === 'r+';
        if (inPlace) before();
        const fd = openSync(target, flags, ...rest);
        if (inPlace) after();
        return fd;
      });
    },
  };
}

const renewalLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'renewed-login-log-'));
test.after(() => fs.rmSync(renewalLogDir, { recursive: true, force: true }));

function logLines() {
  initLogger({ logDir: renewalLogDir, level: 'info', isPackaged: true, version: 'renewed-login-fixture' });
  flushMainLogSync({ enterSyncMode: true });
  const read = () => { flushMainLogSync(); return fs.readFileSync(getCurrentMainLogPath(), 'utf8').split('\n').filter(line => line.includes('codex-renewed-login')); };
  const before = read().length;
  return () => read().slice(before);
}

const fail = code => { throw Object.assign(new Error(`${code}: fixture`), { code }); };

function refuseRename(t, f) {
  const { renameSync } = fs;
  t.mock.method(fs, 'renameSync', (from, to) => (to === f.file ? fail('EPERM') : renameSync(from, to)));
}

const icacls = (file, ...args) => execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [file, ...args],
  { encoding: 'utf8', windowsHide: true });
const readers = file => (WINDOWS ? icacls(file).replace(file, '').replace(/\s+/g, ' ') : (fs.statSync(file).mode & 0o777).toString(8));

function fullDisk(t, f, fits) {
  const { writeFileSync, writeSync } = fs;
  const { writeFile } = fsp;
  const { ino, size } = fs.statSync(f.file, { bigint: true });
  const allocated = fits ? Infinity : Number(size);
  return [
    t.mock.method(fs, 'writeFileSync', (target, ...rest) => (typeof target === 'number' ? fail('ENOSPC') : writeFileSync(target, ...rest))),
    t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
      if (fs.fstatSync(fd, { bigint: true }).ino !== ino) return writeSync(fd, buffer, offset, length, position);
      if (position >= allocated) return fail('ENOSPC');
      return writeSync(fd, buffer, offset, Math.min(length, allocated - position), position);
    }),
    t.mock.method(fsp, 'writeFile', (target, ...rest) => {
      if (target !== f.authPath || fits) return writeFile(target, ...rest);
      fs.closeSync(fs.openSync(target, 'w'));
      return fail('ENOSPC');
    }),
  ];
}

for (const [kind, name] of Object.entries(RENEWED_LOGINS)) {
  test(`a login renewed by the Host is saved whole, even while a desktop has it open: ${name}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    const closed = await renewableLogin(t, kind);
    const identity = () => fs.statSync(closed.file, { bigint: true }).ino;
    const replaced = identity();
    assert.equal(await closed.renew(), 'new');
    assert.deepEqual([closed.saved(), closed.staged()], ['rt-new', []]);
    assert.equal(identity() === replaced, WINDOWS, 'the file is replaced, except on Windows where that would cost its permissions');
    for (const flags of ['r', 'r+']) {
      const f = await renewableLogin(t, kind);
      f.onReply.run = () => f.setHeld(true);
      const desktop = fs.openSync(f.file, flags);
      let seen;
      try {
        assert.equal(await f.renew(), 'new');
        assert.equal(f.saved(), 'rt-new', 'a desktop that opened during the renewal finds the renewed login');
        seen = f.nameOf(fs.readFileSync(desktop, 'utf8'));
      } finally { fs.closeSync(desktop); }
      assert.equal(seen, WINDOWS ? 'rt-new' : 'rt-old', 'what the desktop had open is complete');
      assert.equal(fs.lstatSync(f.authPath).isSymbolicLink(), kind === 'shared');
      assert.deepEqual([f.renewals, f.staged()], [['rt-old'], []]);
    }
  });

  test(`a sign-in saved just before the Host writes a renewed login is kept: ${name}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    const f = await renewableLogin(t, kind);
    f.beforeWrite(() => f.signIn('desktop'));
    assert.equal(await f.renew(), 'desktop');
    assert.deepEqual([f.saved(), f.staged()], ['rt-desktop', []]);
  });

  test(`a login file removed just before the Host writes a renewed login is not brought back: ${name}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    const f = await renewableLogin(t, kind);
    f.beforeWrite(() => fs.unlinkSync(f.authPath));
    const [used] = await Promise.allSettled([f.renew()]);
    assert.equal(used.value, undefined, 'the removed account is not used either');
    assert.deepEqual([f.saved(f.authPath), f.saved(), f.staged()], ['no file', kind === 'shared' ? 'rt-old' : 'no file', []]);
  });

  test(`a sign-in or sign-out while the Host falls back to writing in place wins: ${name}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    for (const moment of ['before', 'after']) {
      for (const [action, saved, used] of [['sign-in', 'rt-desktop', 'desktop'], ['sign-out', 'no file', undefined]]) {
        const f = await renewableLogin(t, kind);
        const desktop = () => {
          if (moment === 'after' || action === 'sign-out') fs.unlinkSync(f.authPath);
          if (action === 'sign-in') (moment === 'after' ? f.signInAt(f.authPath, 'desktop') : f.signIn('desktop'));
        };
        f.onReply.run = () => {
          refuseRename(t, f);
          f.whenOpenedInPlace(...(moment === 'before' ? [desktop] : [() => {}, desktop]));
        };
        const [result] = await Promise.allSettled([f.renew()]);
        assert.deepEqual([f.saved(f.authPath), result.value, f.staged()], [saved, used, []], `${action} ${moment} the file is opened`);
        for (const method of ['renameSync', 'openSync']) fs[method].mock.restore();
      }
    }
  });

  test(`a renewed login is never readable by more people than the one it renews: ${name}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    for (const inPlace of [false, true]) {
      const f = await renewableLogin(t, kind);
      const directory = path.dirname(f.file);
      if (WINDOWS) {
        icacls(directory, '/grant', '*S-1-1-0:(OI)(CI)R');
        icacls(f.file, '/grant:r', `${resolveWindowsAclPrincipal()}:F`);
        icacls(f.file, '/inheritance:r');
      }
      const before = readers(f.file);
      const seen = new Set();
      f.onReply.run = () => {
        if (inPlace) refuseRename(t, f);
        const { openSync } = fs;
        t.mock.method(fs, 'openSync', (target, ...rest) => {
          const fd = openSync(target, ...rest);
          if (path.dirname(fs.realpathSync(target)) === directory) seen.add(readers(fs.realpathSync(target)));
          return fd;
        });
      };
      assert.equal(await f.renew(), 'new');
      if (inPlace) fs.renameSync.mock.restore();
      fs.openSync.mock.restore();
      assert.equal(f.saved(), 'rt-new');
      assert.deepEqual([...seen, readers(f.file)], [before, before]);
      if (WINDOWS) {
        const other = path.join(directory, 'other.json');
        fs.writeFileSync(other, 'fixture');
        assert.notEqual(readers(other), before, 'a new file in this folder is readable by more people');
        t.diagnostic('the private permissions of the Windows login file are unchanged');
      }
    }
  });

  test(`a full disk never costs the login: ${name}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    t = lifoCleanup(t);
    const lines = logLines();
    for (const fits of [true, false]) {
      const f = await renewableLogin(t, kind);
      const before = fs.readFileSync(f.file, 'utf8');
      const restore = [];
      f.onReply.run = () => restore.push(...fullDisk(t, f, fits));
      assert.equal(await f.renew(), 'new', 'this request uses the renewed login');
      assert.equal(f.saved(), fits ? 'rt-new' : 'rt-old');
      if (!fits) assert.equal(fs.readFileSync(f.file, 'utf8'), before);
      assert.deepEqual(f.staged(), []);
      for (const mocked of restore) mocked.mock.restore();
    }
    const logged = lines();
    const expected = [...(WINDOWS ? [] : [/WARN.*written in place.*ENOSPC/]), /WARN.*was not saved.*ENOSPC/];
    assert.equal(logged.length, expected.length);
    for (const [index, line] of logged.entries()) {
      assert.match(line, expected[index]);
      assert.doesNotMatch(line, /rt-|h\.|fixture@/);
    }
  });
}

test('a login file that cannot be replaced is written in place after the same check', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const lines = logLines();
  const f = await renewableLogin(t, 'shared');
  const old = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  old.tokens.access_token += 'x'.repeat(4096);
  fs.writeFileSync(f.file, JSON.stringify(old));
  const longer = fs.statSync(f.file).size;
  const seen = [];
  f.onReply.run = () => {
    refuseRename(t, f);
    const { ftruncateSync } = fs;
    t.mock.method(fs, 'ftruncateSync', (fd, length) => { seen.push(f.saved()); return ftruncateSync(fd, length); });
  };
  assert.equal(await f.renew(), 'new');
  assert.deepEqual([f.saved(), fs.lstatSync(f.authPath).isSymbolicLink(), f.staged()], ['rt-new', true, []]);
  assert.deepEqual(seen, ['rt-new'], 'a desktop reading at any moment finds a complete login');
  assert.ok(fs.statSync(f.file).size < longer - 2048, 'nothing of the longer old login is left');
  if (WINDOWS) assert.deepEqual(lines(), [], 'writing in place is how Windows always saves it');
  else assert.match(lines().join('\n'), /WARN.*written in place.*EPERM/);
  fs.renameSync.mock.restore();
  fs.ftruncateSync.mock.restore();

  const unresolved = await renewableLogin(t, 'default');
  const { realpathSync } = fs;
  unresolved.onReply.run = () => t.mock.method(fs, 'realpathSync', (file, ...rest) => (file === unresolved.authPath ? fail('EPERM') : realpathSync(file, ...rest)));
  assert.equal(await unresolved.renew(), 'new');
  assert.deepEqual([unresolved.saved(), unresolved.staged()], ['rt-new', []]);
  fs.realpathSync.mock.restore();

  const refused = await renewableLogin(t, 'default');
  const { openSync } = fs;
  refused.onReply.run = () => {
    refuseRename(t, refused);
    t.mock.method(fs, 'openSync', (target, ...rest) => (target === refused.authPath ? fail('EACCES') : openSync(target, ...rest)));
  };
  assert.equal(await refused.renew(), 'new');
  assert.deepEqual([refused.saved(), refused.staged()], ['rt-old', []]);
  assert.match(lines().at(-1), /WARN.*was not saved.*EACCES/);
});

test('a renewed login follows the login path as it is when it is written', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const moved = await renewableLogin(t, 'shared');
  moved.beforeWrite(() => {
    const bytes = fs.readFileSync(moved.file);
    fs.unlinkSync(moved.authPath);
    fs.writeFileSync(moved.authPath, bytes, { mode: 0o600 });
  });
  assert.equal(await moved.renew(), 'new');
  assert.deepEqual([moved.saved(moved.authPath), moved.saved(), moved.staged()], ['rt-new', 'rt-old', []]);

  const linked = await renewableLogin(t, 'default');
  const other = path.join(linked.profile, 'legacy-link.json');
  fs.linkSync(linked.file, other);
  fs.chmodSync(other, 0o644);
  assert.equal(await linked.renew(), 'new');
  const { nlink, mode } = fs.statSync(other);
  assert.deepEqual([linked.saved(), linked.saved(other), nlink, linked.staged()], ['rt-new', 'rt-new', 2, []]);
  if (!WINDOWS) assert.equal(mode & 0o777, 0o600);
});

test('the next renewal removes a staged login left by a killed Host, and nothing else', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await renewableLogin(t, 'default');
  const id = '00000000-0000-4000-8000-00000000000';
  const files = [`.cindy-${id}1.codex-login.tmp`, `.cindy-${id}2.codex-login.tmp`, `.cindy-${id}3.tmp`];
  for (const file of files) fs.writeFileSync(path.join(f.home, file), 'fixture');
  const old = new Date(Date.now() - 2 * 3_600_000);
  for (const file of [files[0], files[2]]) fs.utimesSync(path.join(f.home, file), old, old);
  assert.equal(await f.renew(), 'new');
  assert.deepEqual(f.staged().sort(), WINDOWS ? files : files.slice(1), 'Windows never stages one');
});
