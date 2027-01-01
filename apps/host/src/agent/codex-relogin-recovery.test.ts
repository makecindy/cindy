import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostAgentAuth } from './auth-service.js';
import { createCodexLocalCliAuth } from './runtime.js';
import { createHostCodexAccounts } from './provider-config.js';
import { createHostCodexSystemLogin } from './codex-system-login.js';
import { createHostCodexCredentials } from './codex-credentials.js';
import { invalidateHostCodexLogin } from './codex-invalidation.js';
import { createHostUsageService } from './usage-service.js';
import { configureHostOwner } from './claude-auth.mjs';
import {
  activeOwnerScopeKey,
  beginAppSessionBoundary,
} from '../../../desktop/src/main/appSessionState.js';
import {
  bindNativeProviderAuth,
  isNativeProviderAuthBound,
} from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { currentCodexCredentialGeneration } from '../../../desktop/src/main/maker-host/codexCredentialRead.js';
import {
  CODEX_USER_DISCONNECT_REASON,
  readInvalidatedSystemCodexAuthMarker,
} from '../../../desktop/src/main/maker-host/codex-auth-invalidation.js';
import { parseCodexAccountIdentity } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';

const jwt = (n: string, sub = 'person-1', email = 'fixture@example.test') =>
  ['h', Buffer.from(JSON.stringify({ sub, email, n })).toString('base64url'), 's'].join('.');

const authJson = (n: string, accountId = 'workspace-1', sub = 'person-1', email = 'fixture@example.test') =>
  JSON.stringify({
    tokens: {
      access_token: jwt(n, sub, email),
      id_token: jwt(n, sub, email),
      account_id: accountId,
    },
  });

const fakeRateLimits = () => ({
  rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 10, windowMinutes: 300, resetsAt: 1_900_000_000 }, secondary: null, planType: 'plus' },
  rateLimitsByLimitId: null,
  rateLimitResetCredits: null,
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupMainCodexProfile(
  t: test.TestContext,
  opts: {
    shared: boolean;
    outcome: 'ok' | 'fails' | 'hang';
    ownerId?: string;
    nextAuth?: string;
    useInProcessLogin?: boolean;
  },
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-relogin-recovery-')));
  const profileDir = path.join(root, 'profile');
  const codexHome = path.join(profileDir, 'codex-home');
  const systemAuth = path.join(root, 'fake-home', '.codex', 'auth.json');
  const localAuth = path.join(codexHome, 'auth.json');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  configureHostOwner({ userDataDir: profileDir, ownerId: opts.ownerId ?? 'relogin-owner' });

  if (opts.shared) {
    fs.writeFileSync(systemAuth, authJson('old'), { mode: 0o600 });
    try {
      fs.symlinkSync(systemAuth, localAuth, 'file');
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
      fs.linkSync(systemAuth, localAuth);
    }
    bindNativeProviderAuth('openai', { sharedSystem: true });
  } else {
    fs.writeFileSync(localAuth, authJson('old'), { mode: 0o600 });
    bindNativeProviderAuth('openai', { instanceIsolated: true });
  }

  const useInProcessLogin = opts.useInProcessLogin ?? process.platform === 'win32';
  const nextAuth = opts.nextAuth ?? authJson('new');
  const nextPath = path.join(root, 'next.json');
  fs.writeFileSync(nextPath, nextAuth, { mode: 0o600 });
  const bin = path.join(root, 'fake-codex');
  if (!useInProcessLogin) {
    const helper = path.join(root, 'fake-codex-helper.mjs');
    const helperBody = opts.outcome === 'ok'
      ? `import fs from 'node:fs'; import path from 'node:path'; console.log('https://auth.openai.com/oauth/authorize?x=1'); fs.copyFileSync(${JSON.stringify(nextPath)}, path.join(process.env.CODEX_HOME, 'auth.json')); fs.chmodSync(path.join(process.env.CODEX_HOME, 'auth.json'), 0o600);\n`
      : opts.outcome === 'hang'
        ? `console.log('https://auth.openai.com/oauth/authorize?x=1'); setInterval(() => {}, 10_000);\n`
        : 'process.exit(1);\n';
    fs.writeFileSync(helper, helperBody, { mode: 0o600 });
    fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}\n`, { mode: 0o755 });
  }

  let held = false;
  let closed = false;
  const baseAccounts = createHostCodexAccounts(
    { profileDir, getCodexBinary: () => bin },
    { owner: activeOwnerScopeKey(), check() {}, closed: () => closed },
  );
  let winLoginActive = false;
  let winCancelPending: (() => void) | null = null;
  const accounts: ReturnType<typeof createHostCodexAccounts> = useInProcessLogin
    ? {
        ...baseAccounts,
        isCodexAccountLoginActive: (id: string) => (id === 'openai' && winLoginActive) || baseAccounts.isCodexAccountLoginActive(id),
        cancelCodexAccountLogin: (id: string) => {
          if (id === 'openai' && winCancelPending) {
            const cancel = winCancelPending;
            winCancelPending = null;
            cancel();
          }
          baseAccounts.cancelCodexAccountLogin(id);
        },
        loginCodexAccount: async (
          id,
          isCurrent,
          _auth,
          loginOpts,
        ) => {
          if (id !== 'openai') return baseAccounts.loginCodexAccount(id, isCurrent, _auth, loginOpts);
          winLoginActive = true;
          try {
            if (opts.outcome === 'fails') return { ok: false, reason: 'login_failed' };
            if (opts.outcome === 'hang') {
              return await new Promise<{ ok: boolean; reason?: string }>((resolve) => {
                winCancelPending = () => resolve({ ok: false, reason: 'login_cancelled' });
                loginOpts?.onProgress?.('stdout:https://auth.openai.com/oauth/authorize?x=1\n');
              });
            }
            if (!isCurrent()) return { ok: false, reason: 'login_cancelled' };
            const identity = parseCodexAccountIdentity(nextAuth);
            if (!identity) return { ok: false, reason: 'invalid_account' };
            const managedFiles = ['auth.json', 'account.json', 'config.toml', 'disconnected', 'invalidated'] as const;
            const prior = new Map<string, Buffer | null>();
            for (const name of managedFiles) {
              const file = path.join(codexHome, name);
              prior.set(name, fs.existsSync(file) ? fs.readFileSync(file) : null);
            }
            const writeAtomic = (name: string, content: string) => {
              const target = path.join(codexHome, name);
              const tmp = `${target}.tmp-${process.pid}`;
              fs.writeFileSync(tmp, content, { mode: 0o600 });
              fs.renameSync(tmp, target);
            };
            writeAtomic('account.json', JSON.stringify(identity));
            writeAtomic('config.toml', 'cli_auth_credentials_store = "file"\n');
            writeAtomic('auth.json', nextAuth);
            fs.rmSync(path.join(codexHome, 'disconnected'), { force: true });
            fs.rmSync(path.join(codexHome, 'invalidated'), { force: true });
            return {
              ok: true,
              rollbackCredentials: () => {
                for (const name of managedFiles) {
                  const target = path.join(codexHome, name);
                  const bytes = prior.get(name);
                  if (bytes) fs.writeFileSync(target, bytes, { mode: 0o600 });
                  else fs.rmSync(target, { force: true });
                }
                return true;
              },
            };
          } finally {
            winLoginActive = false;
            winCancelPending = null;
          }
        },
      }
    : baseAccounts;
  const createSystemLogin = () => createHostCodexSystemLogin({
    codexHome,
    systemAuthPath: systemAuth,
    loginActive: () => accounts.isCodexAccountLoginActive('openai'),
    isProfileHeld: () => held,
  });
  const systemLogin = createSystemLogin();
  const adapter = createCodexLocalCliAuth(null, undefined, codexHome, accounts, undefined, {
    systemLogin,
    isProfileHeld: () => held,
  });
  const state = () => adapter.getState({ providerId: 'openai', credentialMode: 'oauth-bearer' });
  const service = createHostAgentAuth({
    readApiKey: () => null,
    publish: () => {},
    maker: {
      triggerAgentLogin: (_k: string, o: never) => adapter.triggerLogin(o),
      cancelAgentLogin: async () => adapter.cancelLogin(),
      getAgentAuthState: () => state(),
      refreshAgentLocalModels: async () => false,
      logoutAgent: async () => adapter.logout(),
    } as never,
  });
  t.after(async () => {
    service.close();
    closed = true;
    await accounts.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const invalidate = async () => {
    const rejected = currentCodexCredentialGeneration(localAuth);
    return invalidateHostCodexLogin({
      codexHome,
      systemAuthPath: systemAuth,
      reason: 'token_revoked',
      isCodexAccountProvider: () => false,
      credentialGeneration: rejected ? JSON.stringify(rejected) : null,
      loginInProgress: () => false,
      disposeLocalHost: async () => {},
      onInvalidated: () => {},
    });
  };

  return {
    root,
    profileDir,
    codexHome,
    systemAuth,
    localAuth,
    nextPath,
    accounts,
    systemLogin,
    createSystemLogin,
    adapter,
    service,
    state,
    invalidate,
    setHeld: (value: boolean) => { held = value; },
  };
}

for (const shared of [false, true]) {
  test(`main ChatGPT re-login clears recoveryRequiredReason after live rate-limits RPC and stays clear across restart (shared=${shared})`, {
    timeout: 60_000,
  }, async t => {
    const h = setupMainCodexProfile(t, { shared, outcome: 'ok' });
    assert.equal(await h.invalidate(), 'invalidated');
    assert.deepEqual(await h.state(), {
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: shared ? 'system-shared' : 'instance-isolated',
    });

    const loginResult = await h.service.invoke(
      'maker:auth:trigger-login',
      ['codex', { mode: 'browser', ownerId: 'tab' }],
      'local:window',
    ) as { authenticated: boolean; errorReason?: string; recoveryRequiredReason?: string; credentialScope?: string };
    assert.deepEqual(
      {
        authenticated: loginResult.authenticated,
        errorReason: loginResult.errorReason,
        recoveryRequiredReason: loginResult.recoveryRequiredReason,
        credentialScope: loginResult.credentialScope,
      },
      {
        authenticated: true,
        errorReason: undefined,
        recoveryRequiredReason: 'token_revoked',
        credentialScope: 'instance-isolated',
      },
    );

    const beforeRpc = await h.state();
    assert.equal(beforeRpc.authenticated, true);
    assert.equal(beforeRpc.recoveryRequiredReason, 'token_revoked');
    assert.equal(beforeRpc.credentialScope, 'instance-isolated');
    assert.equal(createHostCodexCredentials(h.profileDir, h.accounts).readAccessToken('openai'), jwt('new'));

    let shouldFailRpc = true;
    const usage = createHostUsageService({
      current: () => true,
      assertCurrent: () => {},
      refuseWhileHeld: () => {},
      isProfileHeld: () => false,
      emitScoped: () => {},
      usage: {
        codexRateLimits: {
          readRateLimits: async (providerId) => {
            const read = async () => {
              if (shouldFailRpc) throw new Error('401 token rejected');
              return fakeRateLimits() as never;
            };
            return providerId && providerId !== 'openai'
              ? read()
              : h.adapter.verifyRecoveryWithAccountRpc(read);
          },
          consumeResetCredit: async () => ({ ok: true }) as never,
          readAccountIdentity: async () => ({ email: 'fixture@example.test', accountId: 'workspace-1' }),
          isOpenAiSubscriptionProviderId: (id) => id === 'openai' || id === 'codex-account-2',
        },
      },
    });

    await assert.rejects(() => usage.readCodexRateLimits(), /401 token rejected/);
    assert.equal((await h.state()).recoveryRequiredReason, 'token_revoked');

    shouldFailRpc = false;
    await usage.readCodexRateLimits('codex-account-2');
    assert.equal((await h.state()).recoveryRequiredReason, 'token_revoked');

    await usage.readCodexRateLimits();
    const afterRpc = await h.state();
    assert.equal(afterRpc.authenticated, true);
    assert.equal(afterRpc.recoveryRequiredReason, undefined);
    assert.equal(afterRpc.credentialScope, 'instance-isolated');
    assert.equal(readInvalidatedSystemCodexAuthMarker(h.codexHome)?.reason, CODEX_USER_DISCONNECT_REASON);

    const restarted = createCodexLocalCliAuth(null, undefined, h.codexHome, h.accounts, undefined, {
      systemLogin: h.createSystemLogin(),
    });
    const afterRestart = await restarted.getState({ providerId: 'openai', credentialMode: 'oauth-bearer' });
    assert.equal(afterRestart.authenticated, true);
    assert.equal(afterRestart.recoveryRequiredReason, undefined);
    assert.equal(afterRestart.credentialScope, 'instance-isolated');
    if (shared) {
      assert.equal(fs.readFileSync(h.systemAuth, 'utf8'), authJson('old'));
    }
  });
}

test('external system-shared ChatGPT renewal clears recoveryRequiredReason and removes marker after live RPC', {
  timeout: 60_000,
}, async t => {
  const h = setupMainCodexProfile(t, { shared: true, outcome: 'ok' });
  assert.equal(await h.invalidate(), 'invalidated');
  fs.writeFileSync(`${h.systemAuth}.next`, authJson('system-new'), { mode: 0o600 });
  fs.renameSync(`${h.systemAuth}.next`, h.systemAuth);

  const restored = await h.state();
  assert.equal(restored.authenticated, true);
  assert.equal(restored.recoveryRequiredReason, 'token_revoked');
  assert.equal(restored.credentialScope, 'system-shared');

  await h.adapter.verifyRecoveryWithAccountRpc(async () => fakeRateLimits());
  assert.equal(readInvalidatedSystemCodexAuthMarker(h.codexHome), null);

  const after = await h.state();
  assert.equal(after.authenticated, true);
  assert.equal(after.recoveryRequiredReason, undefined);
  assert.equal(after.credentialScope, 'system-shared');

  const restarted = createCodexLocalCliAuth(null, undefined, h.codexHome, h.accounts, undefined, {
    systemLogin: h.systemLogin,
  });
  const afterRestart = await restarted.getState({ providerId: 'openai', credentialMode: 'oauth-bearer' });
  assert.equal(afterRestart.authenticated, true);
  assert.equal(afterRestart.recoveryRequiredReason, undefined);
  assert.equal(afterRestart.credentialScope, 'system-shared');
});

test('failed or cancelled re-login, same revoked token, and mid-RPC account/owner/hold changes keep recoveryRequiredReason', {
  timeout: 60_000,
}, async t => {
  const failed = setupMainCodexProfile(t, { shared: false, outcome: 'fails' });
  assert.equal(await failed.invalidate(), 'invalidated');
  const failRes = await failed.service.invoke(
    'maker:auth:trigger-login',
    ['codex', { mode: 'browser', ownerId: 'tab' }],
    'local:window',
  ) as { authenticated: boolean; errorReason?: string };
  assert.equal(failRes.authenticated, false);
  assert.equal(failRes.errorReason, 'login_failed');
  assert.equal(isNativeProviderAuthBound('openai'), false);
  assert.deepEqual(await failed.state(), {
    authenticated: false,
    errorReason: 'token_revoked',
    credentialScope: 'instance-isolated',
  });

  const cancelled = setupMainCodexProfile(t, { shared: false, outcome: 'hang' });
  assert.equal(await cancelled.invalidate(), 'invalidated');
  const started = deferred<void>();
  const pending = cancelled.adapter.triggerLogin({
    mode: 'browser',
    onProgress: () => started.resolve(),
  });
  await started.promise;
  cancelled.adapter.cancelLogin();
  const cancelRes = await pending;
  assert.equal(cancelRes.authenticated, false);
  assert.equal(cancelRes.errorReason, 'login_cancelled');
  assert.deepEqual(await cancelled.state(), {
    authenticated: false,
    errorReason: 'token_revoked',
    credentialScope: 'instance-isolated',
  });

  const sameToken = setupMainCodexProfile(t, { shared: false, outcome: 'ok', nextAuth: authJson('old') });
  assert.equal(await sameToken.invalidate(), 'invalidated');
  const sameRes = await sameToken.adapter.triggerLogin({ mode: 'browser' });
  assert.equal(sameRes.authenticated, false);
  assert.equal(sameRes.errorReason, 'token_revoked');
  assert.equal(isNativeProviderAuthBound('openai'), false);
  await sameToken.adapter.verifyRecoveryWithAccountRpc(async () => fakeRateLimits());
  assert.equal(readInvalidatedSystemCodexAuthMarker(sameToken.codexHome)?.reason, 'token_revoked');

  const swappedAccount = setupMainCodexProfile(t, { shared: false, outcome: 'ok' });
  assert.equal(await swappedAccount.invalidate(), 'invalidated');
  await swappedAccount.adapter.triggerLogin({ mode: 'browser' });
  const rpc1 = deferred<string>();
  const verify1 = swappedAccount.adapter.verifyRecoveryWithAccountRpc(() => rpc1.promise);
  fs.writeFileSync(
    swappedAccount.localAuth,
    authJson('other-user-token', 'workspace-2', 'person-2', 'other@example.test'),
    { mode: 0o600 },
  );
  rpc1.resolve('ok');
  await verify1;
  assert.equal((await swappedAccount.state()).recoveryRequiredReason, 'token_revoked');

  const heldCase = setupMainCodexProfile(t, { shared: false, outcome: 'ok' });
  assert.equal(await heldCase.invalidate(), 'invalidated');
  await heldCase.adapter.triggerLogin({ mode: 'browser' });
  const rpc2 = deferred<string>();
  const verify2 = heldCase.adapter.verifyRecoveryWithAccountRpc(() => rpc2.promise);
  heldCase.setHeld(true);
  rpc2.resolve('ok');
  await verify2;
  heldCase.setHeld(false);
  assert.equal((await heldCase.state()).recoveryRequiredReason, 'token_revoked');

  const ownerChanged = setupMainCodexProfile(t, { shared: false, outcome: 'ok', ownerId: 'owner-a' });
  assert.equal(await ownerChanged.invalidate(), 'invalidated');
  await ownerChanged.adapter.triggerLogin({ mode: 'browser' });
  const rpc3 = deferred<string>();
  const verify3 = ownerChanged.adapter.verifyRecoveryWithAccountRpc(() => rpc3.promise);
  const endBoundary = beginAppSessionBoundary();
  try {
    rpc3.resolve('ok');
    await verify3;
  } finally {
    endBoundary();
  }
  assert.equal((await ownerChanged.state()).recoveryRequiredReason, 'token_revoked');

  const rpc4 = deferred<string>();
  const verify4 = ownerChanged.adapter.verifyRecoveryWithAccountRpc(() => rpc4.promise);
  configureHostOwner({ userDataDir: ownerChanged.profileDir, ownerId: 'owner-b' });
  rpc4.resolve('ok');
  await verify4;
  assert.equal(readInvalidatedSystemCodexAuthMarker(ownerChanged.codexHome)?.reason, 'token_revoked');
  configureHostOwner({ userDataDir: ownerChanged.profileDir, ownerId: 'owner-a' });
  const freshOwnerA = createCodexLocalCliAuth(null, undefined, ownerChanged.codexHome, ownerChanged.accounts, undefined, {
    systemLogin: ownerChanged.systemLogin,
  });
  assert.equal((await freshOwnerA.getState({ providerId: 'openai', credentialMode: 'oauth-bearer' })).recoveryRequiredReason, 'token_revoked');
});
