import { canLinkFile } from './codexAuthTestFs.js';
import { configureOwnerContext } from '../../ownerContext.js';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import * as binaries from '../../agent-binaries/index.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', { spy: true });

// Load the adapter graph during collection, not inside the first assertion
// (cold transforms under the Windows CI pool are unrelated to file identity).
import { haveSameStableFileIdentity } from '../auth-adapters.js';
import {
  CODEX_USER_DISCONNECT_REASON,
  currentCodexAuthFileFingerprint,
  getCodexAuthInvalidationMarkerPath,
  getActiveInvalidatedSystemCodexAuthMarker,
  readInvalidatedSystemCodexAuthMarker,
  restoreInvalidationStateOnStartup,
  settleInvalidationMarkerAfterLogin,
  shouldSuppressLocalCodexAuth,
  writeInvalidatedSystemCodexAuthMarker,
} from '../codex-auth-invalidation.js';

const dirs: string[] = [];

const h = vi.hoisted(() => ({
  userDataDir: '',
  dataOwnerId: null as string | null,
  sessionGeneration: 1,
  sessionBoundaryPending: false,
  isPackaged: true,
}));

// Mirror this fixture's changing profile/owner through the Host-neutral ports.
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => h.userDataDir, userDataPath: (...parts: string[]) => path.join(h.userDataDir, ...parts) }));
configureOwnerContext({
  read: () => ({ dataOwnerId: h.dataOwnerId, generation: h.sessionGeneration, boundaryPending: h.sessionBoundaryPending }),
  fallbackBaseDir: () => h.userDataDir,
});

vi.mock('electron', () => ({
  app: {
    getPath: () => h.userDataDir,
    getAppPath: () => h.userDataDir,
    get isPackaged() {
      return h.isPackaged;
    },
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('@cindy/maker-core', () => ({}));
// File ownership/invalidation does not require the plugin UI or skill discovery.
// Their own fixtures cover discovery; keep this one on the real auth-file path.
vi.mock('../managed-skills.js', () => ({
  listCindyManagedSkills: async () => [],
  cindyManagedSkillRoots: async () => [],
}));
vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({
  disableShareAvailability: () => { throw new Error('Unexpected standby-share mutation in credential test'); },
}));

vi.mock('../codex-auth-file-move', () => ({
  moveCodexAuthFile: async (from: string, to: string) => {
    if (fs.existsSync(to)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    fs.renameSync(from, to);
  },
}));

vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    getActiveAppSession: () => ({
      mode: h.dataOwnerId ? ('cloud' as const) : ('signed-out' as const),
      dataOwnerId: h.dataOwnerId,
      generation: h.sessionGeneration,
    }),
    activeOwnerScopeKey: () =>
      `${h.dataOwnerId ? 'cloud' : 'signed-out'}:${h.dataOwnerId ?? 'none'}:${h.sessionGeneration}`,
    isAppSessionBoundaryPending: () => h.sessionBoundaryPending,
  };
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-auth-marker-'));
  dirs.push(root);
  const codexHome = path.join(root, 'app-codex-home');
  const systemAuth = path.join(root, 'system-codex', 'auth.json');
  const localAuth = path.join(codexHome, 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'system-token' } }));
  return { codexHome, systemAuth, localAuth };
}

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function expectPlatformSharedLink(systemAuth: string, localAuth: string): void {
  const systemStat = fs.statSync(systemAuth);
  // Codex 0.165+ 拒绝 nlink>1。普通共享使用 symlink；只读 Dev 快照可以是独立副本。
  expect(systemStat.nlink).toBe(1);
  if (fs.lstatSync(localAuth).isSymbolicLink()) {
    const localStat = fs.statSync(localAuth);
    expect({ dev: localStat.dev, ino: localStat.ino }).toEqual({
      dev: systemStat.dev,
      ino: systemStat.ino,
    });
    return;
  }
  expect(process.platform).toBe('win32');
  expect(fs.statSync(localAuth).ino).not.toBe(systemStat.ino);
  expect(fs.readFileSync(localAuth, 'utf8')).toBe(fs.readFileSync(systemAuth, 'utf8'));
}

it('compares Codex hard-link identities without Windows number precision collisions', () => {
  expect(
    haveSameStableFileIdentity(
      { dev: 0n, ino: 9_007_199_254_740_992n },
      { dev: 0n, ino: 9_007_199_254_740_993n },
    ),
  ).toBe(false);
  expect(haveSameStableFileIdentity({ dev: 0n, ino: 0n }, { dev: 0n, ino: 0n })).toBe(false);
  expect(haveSameStableFileIdentity({ dev: 7n, ino: 11n }, { dev: 7n, ino: 11n })).toBe(true);
});

it.skipIf(!canLinkFile).each([false, true])('preserves successful shared login and native files when presentation write fails=%s', async (failPresentation) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-shared-mode-'));
  dirs.push(root);
  h.userDataDir = path.join(root, 'user-data');
  h.dataOwnerId = 'owner-a';
  const home = path.join(root, 'home');
  const systemAuth = path.join(home, '.codex', 'auth.json');
  const codexHome = path.join(h.userDataDir, 'codex-home');
  const localAuth = path.join(codexHome, 'auth.json');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    systemAuth,
    JSON.stringify({ tokens: { access_token: 'shared-token', account_id: 'acct-1' } }),
  );
  fs.linkSync(systemAuth, localAuth);
  const { setProviderPresentation, readProviderPresentation } = await import('../provider-presentation-store.js');
  await setProviderPresentation('openai', { name: 'My OpenAI', removed: true });
  const nativeBefore = fs.readFileSync(systemAuth, 'utf8');
  if (failPresentation) {
    const write = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).includes('local-codex-provider-prefs.json')) throw new Error('test disk full');
      return write(...args);
    });
  }
  const chmod = vi.spyOn(fs.promises, 'chmod');
  const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
  const adapter = new DesktopCodexAuthAdapter();
  // Credential lifecycle only; asset preparation is covered in authAssetPreparation.test.ts.
  vi.spyOn(adapter, 'ensureGlobalCodexAssets').mockResolvedValue(true);
  const finishSuccessfulCodexLogin = (
    adapter as unknown as {
      finishSuccessfulCodexLogin(): Promise<{ authenticated: boolean }>;
    }
  ).finishSuccessfulCodexLogin.bind(adapter);

  await expect(finishSuccessfulCodexLogin()).resolves.toMatchObject({ authenticated: true });
  expect(readProviderPresentation('openai')).toEqual({ name: 'My OpenAI', removed: failPresentation });
  expect(fs.readFileSync(systemAuth, 'utf8')).toBe(nativeBefore);
  expect(chmod).not.toHaveBeenCalled();
  expect(fs.statSync(systemAuth).ino).toBe(fs.statSync(localAuth).ino);
});

async function createRecoveryCandidate(
  credentialScope: 'system-shared' | 'instance-isolated' | 'unknown',
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-recovery-proof-'));
  dirs.push(root);
  h.userDataDir = path.join(root, 'user-data');
  h.dataOwnerId = 'owner-a';
  const home = path.join(root, 'home');
  const systemAuth = path.join(home, '.codex', 'auth.json');
  const codexHome = path.join(h.userDataDir, 'codex-home');
  const localAuth = path.join(codexHome, 'auth.json');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    systemAuth,
    JSON.stringify({ tokens: { access_token: 'expired-system-token', account_id: 'acct-1' } }),
  );
  fs.writeFileSync(
    localAuth,
    JSON.stringify({ tokens: { access_token: 'expired-local-token', account_id: 'acct-1' } }),
  );
  if (
    !writeInvalidatedSystemCodexAuthMarker(
      codexHome,
      systemAuth,
      'token_revoked',
      localAuth,
      credentialScope,
      credentialScope === 'system-shared' ? 'owner-a' : undefined,
    )
  ) {
    throw new Error('failed to create Codex recovery marker fixture');
  }
  fs.writeFileSync(
    localAuth,
    JSON.stringify({ tokens: { access_token: 'replacement-token', account_id: 'acct-1' } }),
  );
  const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
  return {
    adapter: new DesktopCodexAuthAdapter(),
    codexHome,
    localAuth,
    markerPath: getCodexAuthInvalidationMarkerPath(codexHome),
    systemAuth,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  h.dataOwnerId = null;
  h.sessionGeneration = 1;
  h.sessionBoundaryPending = false;
  h.isPackaged = true;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Codex system credential suppression marker', () => {
  it.each(['pending-login', 'host-cleanup', 'cache-cleanup', 'owner-generation', 'new-owner-logout'])(
    'does not revoke a replacement owner binding after %s yields', async (phase) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-logout-owner-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = 'owner-a';
      vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
      const codexHome = path.join(h.userDataDir, 'codex-home');
      const localAuth = path.join(codexHome, 'auth.json');
      const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'fixture-token' } }));
      fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-a' }));
      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      const adapter = new DesktopCodexAuthAdapter();
      const gate = deferred();
      const entered = deferred();
      if (phase === 'pending-login') {
        Object.defineProperty(adapter, 'pendingLogin', { value: { promise: gate.promise, cancelled: false } });
        vi.spyOn(adapter, 'cancelLogin').mockImplementation(() => entered.resolve());
      } else if (phase === 'cache-cleanup') {
        const remove = fs.promises.rm.bind(fs.promises);
        vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
          await remove(target, options);
          if (String(target) === path.join(codexHome, 'models_cache.json')) {
            entered.resolve();
            await gate.promise;
          }
        });
      } else {
        adapter.setOnLogoutSuccess(() => { entered.resolve(); return gate.promise; });
      }
      const logout = adapter.logout();
      await entered.promise;
      h.dataOwnerId = phase === 'owner-generation' ? 'owner-a' : 'owner-b';
      h.sessionGeneration += 1;
      const replacement = JSON.stringify({ openai: h.dataOwnerId, selfAuthorized: { openai: h.dataOwnerId } });
      fs.writeFileSync(bindingFile, replacement);
      const nextLogout = phase === 'new-owner-logout' ? adapter.logout() : null;
      gate.resolve();
      await logout;
      if (nextLogout) {
        await nextLogout;
        expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({ revoked: { openai: h.dataOwnerId } });
        expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8')).openai).toBeUndefined();
      } else {
        expect(fs.readFileSync(bindingFile, 'utf8')).toBe(replacement);
      }
      expect(JSON.parse(fs.readFileSync(localAuth, 'utf8')).tokens.access_token).toBe('fixture-token');
      if (phase === 'pending-login') expect(fs.existsSync(getCodexAuthInvalidationMarkerPath(codexHome))).toBe(false);
    },
  );

  it('qualifies the Windows ACL principal when the machine and user names can collide', async () => {
    const { resolveWindowsAclPrincipal } = await import('../auth-adapters.js');

    expect(
      resolveWindowsAclPrincipal({ USERDOMAIN: 'WORKSTATION', USERNAME: 'alex' }, 'fallback'),
    ).toBe('WORKSTATION\\alex');
    expect(
      resolveWindowsAclPrincipal(
        { USERDOMAIN: 'WORKSTATION', USERNAME: 'DOMAIN\\alex' },
        'fallback',
      ),
    ).toBe('DOMAIN\\alex');
    expect(resolveWindowsAclPrincipal({}, 'fallback')).toBe('fallback');
  });

  it('user disconnect persists as reconcile suppression without surfacing an auth error', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    writeInvalidatedSystemCodexAuthMarker(
      codexHome,
      systemAuth,
      CODEX_USER_DISCONNECT_REASON,
      localAuth,
    );

    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: null,
    });
  });

  it('system credential changes do not expire an explicit XDMaker disconnect', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    writeInvalidatedSystemCodexAuthMarker(
      codexHome,
      systemAuth,
      CODEX_USER_DISCONNECT_REASON,
      localAuth,
    );
    fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'new-system-token' } }));

    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)?.reason).toBe(
      CODEX_USER_DISCONNECT_REASON,
    );
    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: null,
    });
  });

  it('persists a disconnect sentinel even when the system credential is currently absent', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.rmSync(systemAuth);

    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)?.reason).toBe(
      CODEX_USER_DISCONNECT_REASON,
    );
  });

  it('keeps the durable disconnect when a later local OAuth token is invalidated', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);

    // 用户在 XDMaker 内显式重登得到隔离 token，之后该 token 又被服务端判失效。
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'local-token' } }));
    expect(
      writeInvalidatedSystemCodexAuthMarker(codexHome, systemAuth, 'token_invalidated', localAuth),
    ).toBe(true);
    fs.rmSync(localAuth);
    fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'new-system-token' } }));

    const marker = getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth);
    expect(marker).toMatchObject({ reason: 'token_invalidated', durableDisconnect: true });
    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: 'token_invalidated',
    });
  });

  it('preserves a matching credential while restoring a committed disconnect', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'old-local-token' } }));
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);
    expect(shouldSuppressLocalCodexAuth(codexHome, localAuth)).toBe(true);

    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: null,
    });
    expect(fs.existsSync(localAuth)).toBe(true);
  });

  it('suppresses a matching local credential after server-side token invalidation', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'invalid-token' } }));
    expect(
      writeInvalidatedSystemCodexAuthMarker(codexHome, systemAuth, 'token_invalidated', localAuth),
    ).toBe(true);

    expect(shouldSuppressLocalCodexAuth(codexHome, localAuth)).toBe(true);
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'new-token' } }));
    expect(shouldSuppressLocalCodexAuth(codexHome, localAuth)).toBe(false);
  });

  it('persists an isolated invalidation without system auth and ignores unrelated system changes', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'invalid-local' } }));
    fs.rmSync(systemAuth);

    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        'token_revoked',
        localAuth,
        'instance-isolated',
      ),
    ).toBe(true);
    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });

    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'unrelated-system' } }));
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
  });

  it('persists an unknown-source invalidation without system auth until Cindy writes a new token', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'legacy-local' } }));
    fs.rmSync(systemAuth);

    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        'token_revoked',
        localAuth,
        'unknown',
      ),
    ).toBe(true);
    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: 'token_revoked',
      credentialScope: 'unknown',
    });

    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'new-cindy-token' } }));
    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: null,
      recoveryRequiredReason: 'token_revoked',
      credentialScope: 'unknown',
    });
    expect(shouldSuppressLocalCodexAuth(codexHome, localAuth)).toBe(false);
  });

  it('keeps system reconcile suppressed after a new isolated local credential replaces it', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'invalid-local' } }));
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        'token_revoked',
        localAuth,
        'instance-isolated',
      ),
    ).toBe(true);

    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'new-local' } }));
    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: null,
      recoveryRequiredReason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
    expect(shouldSuppressLocalCodexAuth(codexHome, localAuth)).toBe(false);
  });

  it('keeps an isolated suppression marker in the successful-login finalizer', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'invalid-local' } }));
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        'token_revoked',
        localAuth,
        'instance-isolated',
      ),
    ).toBe(true);

    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'new-local' } }));
    expect(settleInvalidationMarkerAfterLogin(codexHome, systemAuth)).toEqual({
      keepSuppressed: true,
    });
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
    expect(shouldSuppressLocalCodexAuth(codexHome, localAuth)).toBe(false);
  });

  it('preserves a durable disconnect while a replacement isolated token clears the error', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'old-local' } }));
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        'token_revoked',
        localAuth,
        'instance-isolated',
      ),
    ).toBe(true);

    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'new-local' } }));
    expect(settleInvalidationMarkerAfterLogin(codexHome, systemAuth)).toEqual({
      keepSuppressed: true,
    });
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
      durableDisconnect: true,
    });
    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: null,
      credentialScope: 'instance-isolated',
    });
  });

  it('does not relink a successful isolated login to a same-account system credential', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-isolated-finalize-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'system-token', account_id: 'acct-1' },
      }),
    );
    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'expired-local', account_id: 'acct-1' },
      }),
    );
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        'token_revoked',
        localAuth,
        'instance-isolated',
      ),
    ).toBe(true);

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: false,
      errorReason: 'token_revoked',
    });
    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'new-local-token', account_id: 'acct-1' },
      }),
    );

    const finishSuccessfulCodexLogin = (
      adapter as unknown as {
        finishSuccessfulCodexLogin(): Promise<{ authenticated: boolean }>;
      }
    ).finishSuccessfulCodexLogin.bind(adapter);
    await expect(finishSuccessfulCodexLogin()).resolves.toMatchObject({ authenticated: true });
    expect(fs.readFileSync(localAuth, 'utf8')).not.toBe(fs.readFileSync(systemAuth, 'utf8'));
    expect(JSON.parse(fs.readFileSync(localAuth, 'utf8'))).toMatchObject({
      tokens: { access_token: 'new-local-token', account_id: 'acct-1' },
    });
  });

  // #9316: 旧开发实现的备份不能区分崩溃和原生登出。保留字节供人工恢复,
  // 不凭配对文件自动恢复授权,更不能越过用户断开闸门。
  it('preserves old backup bytes without reviving a suppressed native login', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-swap-before-gate-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    const credential = JSON.stringify({
      account: { email: 'user@example.test' },
      tokens: { access_token: 'system-token', account_id: 'acct-1' },
    });
    fs.writeFileSync(systemAuth, credential);
    // 用户主动断开留下的 durable marker: 对账被抑制。
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);
    // 崩在发布之前: 目标被挪到备份名, 同一次调用的 sidecar 还在。
    fs.renameSync(systemAuth, `${systemAuth}.4242.0.swapbak`);
    fs.writeFileSync(`${systemAuth}.4242.0.copytmp`, credential);

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await adapter.getState({ credentialMode: 'oauth-bearer' });

    expect(fs.existsSync(systemAuth)).toBe(false);
    expect(fs.readFileSync(`${systemAuth}.4242.0.swapbak`, 'utf8')).toBe(credential);
    expect(fs.readFileSync(`${systemAuth}.4242.0.copytmp`, 'utf8')).toBe(credential);
  });

  // 上一轮恢复因瞬时原因失败而留下的配对备份, 在目标被本机 Codex 重建出来之后就是
  // 纯残留: 留着它, 本机 Codex 之后登出(自己删掉 auth.json)时会被下一次对账当成
  // 崩过的替换, 把旧账号凭证倒回来(#9316 review)。
  it('does not consume another profile backup pair or restore it after native logout', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-swap-pair-retire-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    const credential = JSON.stringify({
      account: { email: 'user@example.test' },
      tokens: { access_token: 'system-token', account_id: 'acct-1' },
    });
    fs.writeFileSync(systemAuth, credential);
    fs.writeFileSync(`${systemAuth}.4242.0.swapbak`, credential);
    fs.writeFileSync(`${systemAuth}.4242.0.copytmp`, credential);

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await adapter.getState({ credentialMode: 'oauth-bearer' });

    expect(fs.readFileSync(systemAuth, 'utf8')).toBe(credential);
    expect(fs.readFileSync(`${systemAuth}.4242.0.swapbak`, 'utf8')).toBe(credential);
    expect(fs.readFileSync(`${systemAuth}.4242.0.copytmp`, 'utf8')).toBe(credential);
    fs.unlinkSync(systemAuth);
    await adapter.getState({ credentialMode: 'oauth-bearer' });
    expect(fs.existsSync(systemAuth)).toBe(false);
  });

  it('persists first explicit login provenance before reconciling a different system account', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-first-explicit-login-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({
        account: { email: 'system-a@example.test' },
        tokens: { access_token: 'system-a-token', account_id: 'account-a' },
      }),
    );
    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        account: { email: 'cindy-b@example.test' },
        tokens: { access_token: 'cindy-b-token', account_id: 'account-b' },
      }),
    );

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const finishSuccessfulCodexLogin = (
      adapter as unknown as {
        finishSuccessfulCodexLogin(): Promise<{
          authenticated: boolean;
          credentialScope?: string;
        }>;
      }
    ).finishSuccessfulCodexLogin.bind(adapter);

    await expect(finishSuccessfulCodexLogin()).resolves.toMatchObject({
      authenticated: true,
      credentialScope: 'instance-isolated',
    });
    expect(JSON.parse(fs.readFileSync(localAuth, 'utf8'))).toMatchObject({
      account: { email: 'cindy-b@example.test' },
      tokens: { access_token: 'cindy-b-token', account_id: 'account-b' },
    });
    expect(JSON.parse(fs.readFileSync(systemAuth, 'utf8'))).toMatchObject({
      account: { email: 'system-a@example.test' },
      tokens: { access_token: 'system-a-token', account_id: 'account-a' },
    });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'owner-a',
      selfAuthorized: { openai: 'owner-a' },
      sources: { openai: 'explicit-provider-oauth' },
      instanceIsolatedCredential: { openai: 'owner-a' },
    });
  });

  it.skipIf(!canLinkFile)('reclassifies a shared invalidation as isolated after an explicit Cindy login', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-shared-to-isolated-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'expired-system-token', account_id: 'acct-1' },
      }),
    );
    fs.linkSync(systemAuth, localAuth);
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-a' }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: true,
      credentialScope: 'system-shared',
    });
    await expect(adapter.invalidate('token_revoked')).resolves.toBeUndefined();
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'system-shared',
    });

    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'new-cindy-token', account_id: 'acct-1' },
      }),
    );
    const finishSuccessfulCodexLogin = (
      adapter as unknown as {
        finishSuccessfulCodexLogin(): Promise<{
          authenticated: boolean;
          credentialScope?: string;
          recoveryRequiredReason?: string;
        }>;
      }
    ).finishSuccessfulCodexLogin.bind(adapter);

    await expect(finishSuccessfulCodexLogin()).resolves.toMatchObject({
      authenticated: true,
      recoveryRequiredReason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });

    await adapter.verifyRecoveryWithAccountRpc(async () => undefined);
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: CODEX_USER_DISCONNECT_REASON,
      credentialScope: 'instance-isolated',
      durableDisconnect: true,
    });

    const restartedAdapter = new DesktopCodexAuthAdapter();
    await expect(
      restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
    ).resolves.toMatchObject({
      authenticated: true,
      credentialScope: 'instance-isolated',
    });
    expect(fs.readFileSync(localAuth, 'utf8')).not.toBe(fs.readFileSync(systemAuth, 'utf8'));
    expect(JSON.parse(fs.readFileSync(localAuth, 'utf8'))).toMatchObject({
      tokens: { access_token: 'new-cindy-token' },
    });
  });

  it('does not confirm an account probe after the active owner generation changes', async () => {
    const { adapter, codexHome } = await createRecoveryCandidate('instance-isolated');
    const accountRpc = deferred<string>();
    const verification = adapter.verifyRecoveryWithAccountRpc(() => accountRpc.promise);

    h.sessionGeneration += 1;
    accountRpc.resolve('usage-result');

    await expect(verification).resolves.toBe('usage-result');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
  });

  it('does not confirm an account probe after the local credential changes', async () => {
    const { adapter, codexHome, localAuth } = await createRecoveryCandidate('instance-isolated');
    const accountRpc = deferred<string>();
    const verification = adapter.verifyRecoveryWithAccountRpc(() => accountRpc.promise);

    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'newer-token', account_id: 'acct-1' } }),
    );
    accountRpc.resolve('usage-result');

    await expect(verification).resolves.toBe('usage-result');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
  });

  it('does not confirm an account probe while a new tracked login is pending', async () => {
    const { adapter, codexHome } = await createRecoveryCandidate('instance-isolated');
    const accountRpc = deferred<string>();
    const verification = adapter.verifyRecoveryWithAccountRpc(() => accountRpc.promise);
    const loginBarrier = deferred<void>();
    const startTrackedLogin = (
      adapter as unknown as {
        startTrackedLogin(
          opts?: undefined,
          waitFor?: Promise<unknown>,
        ): Promise<{ authenticated: boolean; errorReason?: string }>;
      }
    ).startTrackedLogin.bind(adapter);
    const login = startTrackedLogin(undefined, loginBarrier.promise);

    accountRpc.resolve('usage-result');

    await expect(verification).resolves.toBe('usage-result');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });

    adapter.cancelLogin();
    loginBarrier.resolve();
    await expect(login).resolves.toMatchObject({
      authenticated: false,
      errorReason: 'login_cancelled',
    });
  });

  it('does not confirm an account probe while an app-session boundary is pending', async () => {
    const { adapter, codexHome } = await createRecoveryCandidate('instance-isolated');
    const accountRpc = deferred<string>();
    const verification = adapter.verifyRecoveryWithAccountRpc(() => accountRpc.promise);

    h.sessionBoundaryPending = true;
    accountRpc.resolve('usage-result');

    await expect(verification).resolves.toBe('usage-result');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
  });

  it('does not consume a recovery marker created after an account probe starts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-late-recovery-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'system-token' } }));
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'local-token' } }));
    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const accountRpc = deferred<string>();
    const verification = adapter.verifyRecoveryWithAccountRpc(() => accountRpc.promise);

    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        'token_revoked',
        localAuth,
        'instance-isolated',
      ),
    ).toBe(true);
    accountRpc.resolve('usage-result');

    await expect(verification).resolves.toBe('usage-result');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
  });

  it('returns account usage but keeps isolated recovery pending when sentinel persistence fails', async () => {
    const { adapter, codexHome, markerPath } = await createRecoveryCandidate('instance-isolated');
    const realRenameSync = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === markerPath) throw new Error('EIO: marker rename failed');
      return realRenameSync(from, to);
    });

    await expect(adapter.verifyRecoveryWithAccountRpc(async () => 'usage-result')).resolves.toBe(
      'usage-result',
    );
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
  });

  it('returns account usage but keeps shared recovery pending when marker removal fails', async () => {
    const { adapter, codexHome, markerPath } = await createRecoveryCandidate('system-shared');
    const realUnlinkSync = fs.unlinkSync.bind(fs);
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (String(file) === markerPath) throw new Error('EPERM: marker is locked');
      return realUnlinkSync(file);
    });

    await expect(adapter.verifyRecoveryWithAccountRpc(async () => 'usage-result')).resolves.toBe(
      'usage-result',
    );
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'system-shared',
    });
  });

  it.skipIf(!canLinkFile)('fails login finalization before rebinding when the recovered scope cannot be persisted', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-scope-persist-fail-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const markerPath = getCodexAuthInvalidationMarkerPath(codexHome);
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'expired-system-token', account_id: 'acct-1' } }),
    );
    fs.linkSync(systemAuth, localAuth);
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-a' }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await adapter.getState({ credentialMode: 'oauth-bearer' });
    await adapter.invalidate('token_revoked');
    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'new-cindy-token', account_id: 'acct-1' } }),
    );

    const realRenameSync = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === markerPath) throw new Error('EIO: marker rename failed');
      return realRenameSync(from, to);
    });
    const finishSuccessfulCodexLogin = (
      adapter as unknown as {
        finishSuccessfulCodexLogin(): Promise<{ authenticated: boolean; errorReason?: string }>;
      }
    ).finishSuccessfulCodexLogin.bind(adapter);

    await expect(finishSuccessfulCodexLogin()).resolves.toEqual({
      authenticated: false,
      errorReason: 'login_finalize_error:failed_to_persist_auth_boundary',
    });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).not.toHaveProperty('openai');
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'system-shared',
    });
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
    });
  });

  it('blocks every token read when a Windows lock leaves the disconnected local file behind', async () => {
    const { codexHome: fixtureCodexHome, systemAuth } = fixture();
    h.userDataDir = path.join(path.dirname(fixtureCodexHome), 'user-data');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        account: { email: 'old@example.test' },
        tokens: { access_token: 'old-local-token', account_id: 'old-account' },
      }),
    );
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);

    const realUnlinkSync = fs.unlinkSync.bind(fs);
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (String(file) === localAuth) throw new Error('EPERM: file is locked');
      return realUnlinkSync(file);
    });
    const { DesktopCodexAuthAdapter, readCodexOneShotCreds } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();

    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toEqual({
      authenticated: false,
      errorReason: CODEX_USER_DISCONNECT_REASON,
    });
    await expect(adapter.getAccessToken()).resolves.toBeNull();
    await expect(adapter.getAccountId()).resolves.toBeNull();
    expect(readCodexOneShotCreds()).toBeNull();
    expect(fs.existsSync(localAuth)).toBe(true);
  });

  it('uses the ChatGPT workspace claim and never falls back account identity to JWT sub', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-workspace-id-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    fs.mkdirSync(codexHome, { recursive: true });

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        tokens: {
          access_token: 'local-token',
          id_token: idToken({ sub: 'user-subject' }),
        },
      }),
    );
    await expect(adapter.getAccountId()).resolves.toBeNull();

    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        tokens: {
          access_token: 'local-token',
          id_token: idToken({
            sub: 'user-subject',
            'https://api.openai.com/auth': { chatgpt_account_id: 'workspace-actual' },
          }),
        },
      }),
    );
    await expect(adapter.getAccountId()).resolves.toBe('workspace-actual');
  });

  it('finishes logout cleanup after a durable disconnect when Windows keeps auth.json locked', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-auth-logout-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const modelsCache = path.join(codexHome, 'models_cache.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'old-local-token', account_id: 'old-account' } }),
    );
    fs.writeFileSync(modelsCache, JSON.stringify({ models: [{ slug: 'old-account-model' }] }));

    const {
      clearCodexAuthBoundaryStateBeforeLogin,
      DesktopCodexAuthAdapter,
      readCodexOneShotCreds,
    } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
    adapter.setOnLogoutSuccess(onLogoutSuccess);
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    await expect(adapter.logout()).resolves.toBeUndefined();
    expect(onLogoutSuccess).toHaveBeenCalledTimes(1);
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toEqual({
      authenticated: false,
      errorReason: CODEX_USER_DISCONNECT_REASON,
    });
    expect(readCodexOneShotCreds()).toBeNull();
    expect(fs.existsSync(localAuth)).toBe(true);
    expect(fs.existsSync(modelsCache)).toBe(false);

    // 文件仍锁定时登录前门禁 fail-closed；锁释放后的下一次重试会自动删掉残留。
    rmSpy.mockRejectedValueOnce(new Error('EPERM: file is still locked'));
    await expect(clearCodexAuthBoundaryStateBeforeLogin(codexHome)).resolves.toBe(false);
    expect(fs.existsSync(localAuth)).toBe(true);
    await expect(clearCodexAuthBoundaryStateBeforeLogin(codexHome)).resolves.toBe(true);
    expect(fs.existsSync(localAuth)).toBe(false);
  });

  it('rejects explicit logout when the provider binding mutation lock is unavailable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-auth-binding-lock-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    fs.mkdirSync(path.join(h.userDataDir, 'native-provider-auth.json.mutation-lock.db'), {
      recursive: true,
    });

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();

    await expect(adapter.logout()).rejects.toThrow(
      'failed to acquire native provider binding mutation lock',
    );
  });

  it('clears a pending recovery state when the user explicitly logs out', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-recovery-logout-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({ openai: 'owner-a', selfAuthorized: { openai: 'owner-a' } }),
    );
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'expired-token' } }));
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        path.join(root, 'empty-home', '.codex', 'auth.json'),
        'token_revoked',
        localAuth,
        'instance-isolated',
      ),
    ).toBe(true);
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'replacement-token' } }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: true,
      recoveryRequiredReason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });

    await expect(adapter.logout()).resolves.toBeUndefined();
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toEqual({
      authenticated: false,
      errorReason: CODEX_USER_DISCONNECT_REASON,
    });
  });

  it('removes an unowned model cache before login and fails closed while it is locked', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-model-cache-login-'));
    dirs.push(root);
    const codexHome = path.join(root, 'codex-home');
    const cachePath = path.join(codexHome, 'models_cache.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify({ models: [{ slug: 'old-account-model' }] }));

    const { clearCodexAuthBoundaryStateBeforeLogin } = await import('../auth-adapters.js');
    const rmSpy = vi.spyOn(fs.promises, 'rm');
    rmSpy.mockRejectedValueOnce(new Error('EPERM: model cache is locked'));

    await expect(clearCodexAuthBoundaryStateBeforeLogin(codexHome)).resolves.toBe(false);
    expect(fs.existsSync(cachePath)).toBe(true);
    await expect(clearCodexAuthBoundaryStateBeforeLogin(codexHome)).resolves.toBe(true);
    expect(fs.existsSync(cachePath)).toBe(false);
  });

  it('awaits the async invalidation finalizer after disk and host cleanup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-invalidation-finalizer-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const cachePath = path.join(codexHome, 'models_cache.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({
        openai: 'owner-a',
        selfAuthorized: { openai: 'owner-a' },
      }),
    );
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'expired-token' } }));
    fs.writeFileSync(cachePath, JSON.stringify({ models: [{ slug: 'old-account-model' }] }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const order: string[] = [];
    let releaseFinalizer!: () => void;
    const finalizer = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push('finalizer-start');
          releaseFinalizer = () => {
            order.push('finalizer-end');
            resolve();
          };
        }),
    );
    adapter.setOnLogoutSuccess(async () => {
      order.push('host-disposed');
    });
    adapter.setOnInvalidatedBroadcast(finalizer);

    const invalidation = adapter.invalidate('token_invalidated');
    await vi.waitFor(() =>
      expect(finalizer).toHaveBeenCalledWith('token_invalidated', 'instance-isolated'),
    );
    expect(order).toEqual(['host-disposed', 'finalizer-start']);
    expect(fs.existsSync(localAuth)).toBe(false);
    expect(fs.existsSync(cachePath)).toBe(false);

    let settled = false;
    void invalidation.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseFinalizer();
    await expect(invalidation).resolves.toBeUndefined();
    expect(order).toEqual(['host-disposed', 'finalizer-start', 'finalizer-end']);
  });

  it('keeps invalidation recovery actionable when auth.json remains locked', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-invalidation-locked-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const cachePath = path.join(codexHome, 'models_cache.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({ openai: 'owner-a', selfAuthorized: { openai: 'owner-a' } }),
    );
    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'expired-token', account_id: 'acct-1' } }),
    );
    fs.writeFileSync(cachePath, JSON.stringify({ models: [{ slug: 'old-account-model' }] }));

    const { DesktopCodexAuthAdapter, readCodexOneShotCreds } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
    const broadcast = vi.fn().mockResolvedValue(undefined);
    adapter.setOnLogoutSuccess(onLogoutSuccess);
    adapter.setOnInvalidatedBroadcast(broadcast);
    const realRm = fs.promises.rm.bind(fs.promises);
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === localAuth) throw new Error('EPERM: auth is locked');
      return realRm(target, options);
    });

    await expect(adapter.invalidate('token_revoked')).resolves.toBeUndefined();
    expect(onLogoutSuccess).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith('token_revoked', 'instance-isolated');
    expect(fs.existsSync(localAuth)).toBe(true);
    expect(fs.existsSync(cachePath)).toBe(false);
    await expect(adapter.getAccessToken()).resolves.toBeNull();
    expect(readCodexOneShotCreds()).toBeNull();
  });

  // #9316 / unit: invalidate → restart → native atomic replacement must not revive
  // a rejected standalone Windows credential. The old host-only fixture missed this
  // topology split; real symlinks must still expose F3 pending account-RPC verification.
  describe.each([
    { platform: 'win32', linkType: 'hardlink' },
    { platform: 'win32', linkType: 'symlink' },
    { platform: 'darwin', linkType: 'symlink' },
  ] as const)('unproven child suppression ($platform/$linkType)', ({ platform, linkType }) => {
    it.skipIf(linkType === 'symlink' && !canLinkFile)(
      'persists suppression without modifying shared F2',
      async () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-unproven-child-'));
        dirs.push(root);
        h.userDataDir = path.join(root, 'user-data');
        h.dataOwnerId = 'owner-a';
        const home = path.join(root, 'home');
        const systemAuth = path.join(home, '.codex', 'auth.json');
        const codexHome = path.join(h.userDataDir, 'codex-home');
        const localAuth = path.join(codexHome, 'auth.json');
        const markerPath = getCodexAuthInvalidationMarkerPath(codexHome);
        vi.spyOn(os, 'homedir').mockReturnValue(home);
        fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
        fs.mkdirSync(codexHome, { recursive: true });
        fs.writeFileSync(
          systemAuth,
          JSON.stringify({ tokens: { access_token: 'system-f2-token', account_id: 'acct-1' } }),
          { mode: 0o600 },
        );
        if (linkType === 'hardlink') fs.linkSync(systemAuth, localAuth);
        else fs.symlinkSync(systemAuth, localAuth, 'file');
        fs.writeFileSync(
          path.join(h.userDataDir, 'native-provider-auth.json'),
          JSON.stringify({
            openai: 'owner-a',
            sharedSystemCredential: { openai: 'owner-a' },
          }),
        );
        const f2Bytes = fs.readFileSync(systemAuth);
        const f2Stat = fs.statSync(systemAuth);
        const rmSpy = vi.spyOn(fs.promises, 'rm');
        const chmodSpy = vi.spyOn(fs.promises, 'chmod');
        const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
        const adapter = new DesktopCodexAuthAdapter();
        const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
        const broadcast = vi.fn().mockResolvedValue(undefined);
        adapter.setOnLogoutSuccess(onLogoutSuccess);
        adapter.setOnInvalidatedBroadcast(broadcast);

        await expect(
          adapter.invalidate('child_auth_rejected', { credentialAttribution: 'unproven' }),
        ).resolves.toBeUndefined();

        expect(onLogoutSuccess).not.toHaveBeenCalled();
        expect(broadcast).toHaveBeenCalledWith('child_auth_rejected', 'system-shared', false);
        expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
          reason: 'child_auth_rejected',
          credentialScope: 'system-shared',
          recoveryOwnerId: 'owner-a',
          unprovenCredentialAttribution: true,
        });
        expect(rmSpy).not.toHaveBeenCalled();
        expect(chmodSpy).not.toHaveBeenCalled();
        expect(fs.readFileSync(systemAuth)).toEqual(f2Bytes);
        expect(fs.readFileSync(localAuth)).toEqual(f2Bytes);
        expect(fs.statSync(systemAuth)).toMatchObject({ ino: f2Stat.ino, mode: f2Stat.mode });
        await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
          authenticated: false,
          errorReason: 'child_auth_rejected',
          credentialScope: 'system-shared',
        });

        const restartedAdapter = new DesktopCodexAuthAdapter();
        await expect(
          restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
        ).resolves.toMatchObject({
          authenticated: false,
          errorReason: 'child_auth_rejected',
          credentialScope: 'system-shared',
        });
        expect(fs.readFileSync(systemAuth)).toEqual(f2Bytes);
        expect(fs.readFileSync(localAuth)).toEqual(f2Bytes);

        rmSpy.mockRestore();
        const replacement = path.join(path.dirname(systemAuth), 'auth.f3.json');
        fs.writeFileSync(
          replacement,
          JSON.stringify({ tokens: { access_token: 'system-f3-token', account_id: 'acct-1' } }),
          { mode: 0o600 },
        );
        fs.renameSync(replacement, systemAuth);
        const f3Bytes = fs.readFileSync(systemAuth);
        const f3Stat = fs.statSync(systemAuth);
        if (linkType === 'hardlink') {
          // The native replacement left the old inode as a standalone Windows file.
          // Preserving it is intentional; it remains unusable until explicit login.
          for (const reader of [restartedAdapter, new DesktopCodexAuthAdapter()]) {
            await expect(reader.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
              authenticated: false,
              errorReason: 'child_auth_rejected',
            });
            await expect(reader.getAccessToken()).resolves.toBeNull();
          }
          expect(fs.readFileSync(localAuth)).toEqual(f2Bytes);
          expect(fs.statSync(localAuth)).toMatchObject({ ino: f2Stat.ino, nlink: 1 });
          expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
            reason: 'child_auth_rejected',
            unprovenCredentialAttribution: true,
          });
        } else {
          await expect(
            restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
          ).resolves.toMatchObject({
            authenticated: true,
            credentialScope: 'system-shared',
            recoveryRequiredReason: 'child_auth_rejected',
          });
          await expect(restartedAdapter.getAccessToken()).resolves.toBe('system-f3-token');
          await restartedAdapter.verifyRecoveryWithAccountRpc(async () => undefined);
          expect(fs.existsSync(markerPath)).toBe(false);
        }
        expect(fs.readFileSync(systemAuth)).toEqual(f3Bytes);
        expect(fs.statSync(systemAuth)).toMatchObject({ ino: f3Stat.ino, mode: f3Stat.mode });
        expect(chmodSpy).not.toHaveBeenCalled();
      },
    );
  });

  it('keeps unproven shared suppression across restart when marker commit fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-unproven-marker-fail-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const markerPath = getCodexAuthInvalidationMarkerPath(codexHome);
    const bindingPath = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-f2-token', account_id: 'acct-1' } }),
      { mode: 0o600 },
    );
    if (process.platform === 'win32') fs.linkSync(systemAuth, localAuth);
    else fs.symlinkSync(systemAuth, localAuth);
    fs.writeFileSync(
      bindingPath,
      JSON.stringify({
        openai: 'owner-a',
        sharedSystemCredential: { openai: 'owner-a' },
        sources: { openai: 'native-harness-inherited' },
      }),
    );
    const f2Bytes = fs.readFileSync(systemAuth);
    const f2Stat = fs.statSync(systemAuth);
    const realRenameSync = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === markerPath) throw new Error('EIO: marker rename failed');
      return realRenameSync(from, to);
    });
    const rm = vi.spyOn(fs.promises, 'rm');
    const chmod = vi.spyOn(fs.promises, 'chmod');
    const { DesktopCodexAuthAdapter, readCodexOneShotCreds } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const broadcast = vi.fn();
    adapter.setOnInvalidatedBroadcast(broadcast);

    await adapter.invalidate('child_auth_rejected', { credentialAttribution: 'unproven' });

    expect(broadcast).toHaveBeenCalledWith('child_auth_rejected', 'unknown', false);
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingPath, 'utf8'))).toMatchObject({
      revoked: { openai: 'owner-a' },
    });
    expect(fs.readFileSync(systemAuth)).toEqual(f2Bytes);
    expect(fs.readFileSync(localAuth)).toEqual(f2Bytes);
    expect(fs.statSync(systemAuth)).toMatchObject({ ino: f2Stat.ino, mode: f2Stat.mode });
    expect(rm).not.toHaveBeenCalled();
    expect(chmod).not.toHaveBeenCalled();

    const restartedAdapter = new DesktopCodexAuthAdapter();
    await expect(
      restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
    ).resolves.toMatchObject({ authenticated: false });
    await expect(restartedAdapter.getAccessToken()).resolves.toBeNull();
    expect(readCodexOneShotCreds(restartedAdapter)).toBeNull();
    expect(JSON.parse(fs.readFileSync(bindingPath, 'utf8'))).toMatchObject({
      revoked: { openai: 'owner-a' },
    });
    expect(fs.readFileSync(systemAuth)).toEqual(f2Bytes);
    expect(fs.readFileSync(localAuth)).toEqual(f2Bytes);
    expect(rm).not.toHaveBeenCalled();
    expect(chmod).not.toHaveBeenCalled();
  });

  it('keeps an unproven isolated boundary until the local credential changes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-unproven-isolated-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-token', account_id: 'acct-system' } }),
    );
    const localF2 = JSON.stringify({
      tokens: { access_token: 'isolated-f2-token', account_id: 'acct-local' },
    });
    fs.writeFileSync(localAuth, localF2);
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({
        openai: 'owner-a',
        selfAuthorized: { openai: 'owner-a' },
        sources: { openai: 'explicit-provider-oauth' },
        instanceIsolatedCredential: { openai: 'owner-a' },
      }),
    );
    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await adapter.invalidate('isolated_child_auth_rejected', {
      credentialAttribution: 'unproven',
    });
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'isolated_child_auth_rejected',
      credentialScope: 'instance-isolated',
      unprovenCredentialAttribution: true,
    });

    const restartedAdapter = new DesktopCodexAuthAdapter();
    await expect(
      restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
    ).resolves.toMatchObject({ authenticated: false, errorReason: 'isolated_child_auth_rejected' });

    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-f3-token', account_id: 'acct-system' } }),
    );
    await expect(
      restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
    ).resolves.toMatchObject({ authenticated: false, errorReason: 'isolated_child_auth_rejected' });
    expect(fs.readFileSync(localAuth, 'utf8')).toBe(localF2);

    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'isolated-f3-token', account_id: 'acct-local' } }),
    );
    await expect(
      restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
    ).resolves.toMatchObject({
      authenticated: true,
      credentialScope: 'instance-isolated',
      recoveryRequiredReason: 'isolated_child_auth_rejected',
    });
  });

  it('fails closed when the invalidation marker cannot be committed and restores suppression after login', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-invalidation-marker-fail-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const markerPath = path.join(codexHome, 'auth-invalidated-system.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'system-token', account_id: 'acct-1' },
      }),
    );
    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'expired-local', account_id: 'acct-1' },
      }),
    );
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({ openai: 'owner-a', selfAuthorized: { openai: 'owner-a' } }),
    );

    const realRenameSync = fs.renameSync.bind(fs);
    let failMarkerCommit = true;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (failMarkerCommit && String(to) === markerPath) {
        failMarkerCommit = false;
        throw new Error('EIO: marker rename failed');
      }
      return realRenameSync(from, to);
    });
    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const broadcast = vi.fn().mockResolvedValue(undefined);
    adapter.setOnInvalidatedBroadcast(broadcast);

    await expect(adapter.invalidate('token_revoked')).resolves.toBeUndefined();
    expect(broadcast).toHaveBeenCalledWith('token_revoked', 'unknown');
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(h.userDataDir, 'native-provider-auth.json'), 'utf8')),
    ).toMatchObject({ revoked: { openai: 'owner-a' } });
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'unknown',
    });

    // Simulate a process restart: the coarse provider revocation must still block system reclaim
    // even though the richer codex-home marker never committed. A later explicit Cindy login then
    // proves that the replacement credential is instance-isolated.
    const restartedAdapter = new DesktopCodexAuthAdapter();
    await expect(restartedAdapter.getAccessToken()).resolves.toBeNull();
    expect(fs.existsSync(localAuth)).toBe(false);

    fs.writeFileSync(
      localAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'new-local-token', account_id: 'acct-1' },
      }),
    );
    const finishSuccessfulCodexLogin = (
      restartedAdapter as unknown as {
        finishSuccessfulCodexLogin(): Promise<{ authenticated: boolean }>;
      }
    ).finishSuccessfulCodexLogin.bind(restartedAdapter);
    await expect(finishSuccessfulCodexLogin()).resolves.toMatchObject({
      authenticated: true,
      recoveryRequiredReason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
    expect(fs.readFileSync(localAuth, 'utf8')).not.toBe(fs.readFileSync(systemAuth, 'utf8'));
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).toMatchObject({
      reason: 'token_revoked',
      credentialScope: 'instance-isolated',
    });
    await expect(restartedAdapter.getAccessToken()).resolves.toBe('new-local-token');
    await restartedAdapter.verifyRecoveryWithAccountRpc(async () => undefined);
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).toMatchObject({
      reason: CODEX_USER_DISCONNECT_REASON,
      credentialScope: 'instance-isolated',
      durableDisconnect: true,
    });
  });

  it('lets explicit logout upgrade an invalidation already in progress', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-invalidation-logout-race-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ openai: 'owner-a', selfAuthorized: { openai: 'owner-a' } }),
    );
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'expired-token' } }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const cleanupGate = deferred();
    const broadcast = vi.fn().mockResolvedValue(undefined);
    adapter.setOnLogoutSuccess(() => cleanupGate.promise);
    adapter.setOnInvalidatedBroadcast(broadcast);

    const invalidation = adapter.invalidate('token_invalidated');
    await vi.waitFor(() => expect(fs.existsSync(localAuth)).toBe(false));
    const explicitLogout = adapter.logout();
    cleanupGate.resolve();

    await expect(invalidation).resolves.toBeUndefined();
    await expect(explicitLogout).resolves.toBeUndefined();
    expect(broadcast).not.toHaveBeenCalled();
    expect(
      getActiveInvalidatedSystemCodexAuthMarker(
        codexHome,
        path.join(root, 'empty-home', '.codex', 'auth.json'),
      ),
    ).toMatchObject({
      reason: CODEX_USER_DISCONNECT_REASON,
      durableDisconnect: true,
    });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      revoked: { openai: 'owner-a' },
    });
  });

  it('keeps explicit logout authoritative when invalidation arrives during cleanup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-logout-invalidation-race-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ openai: 'owner-a', selfAuthorized: { openai: 'owner-a' } }),
    );
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'active-token' } }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const cleanupGate = deferred();
    const broadcast = vi.fn().mockResolvedValue(undefined);
    const cleanup = vi.fn(() => cleanupGate.promise);
    adapter.setOnLogoutSuccess(cleanup);
    adapter.setOnInvalidatedBroadcast(broadcast);

    const explicitLogout = adapter.logout();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
    expect(fs.existsSync(localAuth)).toBe(true);
    const invalidation = adapter.invalidate('token_invalidated');
    cleanupGate.resolve();

    await expect(explicitLogout).resolves.toBeUndefined();
    await expect(invalidation).resolves.toBeUndefined();
    expect(broadcast).not.toHaveBeenCalled();
    expect(
      getActiveInvalidatedSystemCodexAuthMarker(
        codexHome,
        path.join(root, 'empty-home', '.codex', 'auth.json'),
      ),
    ).toMatchObject({
      reason: CODEX_USER_DISCONNECT_REASON,
      durableDisconnect: true,
    });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      revoked: { openai: 'owner-a' },
    });
  });

  it('ignores a stale invalidation after explicit logout has already completed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-logout-stale-invalidation-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'empty-home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({ openai: 'owner-a', selfAuthorized: { openai: 'owner-a' } }),
    );
    fs.writeFileSync(localAuth, JSON.stringify({ tokens: { access_token: 'active-token' } }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const broadcast = vi.fn().mockResolvedValue(undefined);
    adapter.setOnInvalidatedBroadcast(broadcast);

    await expect(adapter.logout()).resolves.toBeUndefined();
    await expect(adapter.invalidate('token_invalidated')).resolves.toBeUndefined();
    expect(broadcast).not.toHaveBeenCalled();
    expect(
      getActiveInvalidatedSystemCodexAuthMarker(
        codexHome,
        path.join(root, 'empty-home', '.codex', 'auth.json'),
      ),
    ).toMatchObject({
      reason: CODEX_USER_DISCONNECT_REASON,
      durableDisconnect: true,
    });
  });

  it('keeps a legacy reason-only disconnect authoritative over a late invalidation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-legacy-disconnect-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'old-token' } }));
    fs.linkSync(systemAuth, localAuth);
    const stat = fs.statSync(systemAuth);
    fs.writeFileSync(
      getCodexAuthInvalidationMarkerPath(codexHome),
      JSON.stringify({
        reason: CODEX_USER_DISCONNECT_REASON,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      }),
    );

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const broadcast = vi.fn();
    adapter.setOnInvalidatedBroadcast(broadcast);

    await expect(adapter.invalidate('token_revoked')).resolves.toBeUndefined();
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: CODEX_USER_DISCONNECT_REASON,
    });
    expect(broadcast).not.toHaveBeenCalled();
  });

  it.skipIf(!canLinkFile)('remembers a shared source across atomic system replacement and reclaims the renewed login', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-shared-recovery-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-b';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'expired-system-token', account_id: 'acct-1' },
      }),
    );
    fs.linkSync(systemAuth, localAuth);
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ legacyClaimOwner: 'owner-a', openai: 'owner-b' }),
    );

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: true,
      authSource: 'oauth',
      credentialScope: 'system-shared',
    });
    const expiredGeneration = adapter.captureCredentialGeneration();
    expect(expiredGeneration).not.toBeNull();
    expectPlatformSharedLink(systemAuth, localAuth);

    const replacement = path.join(path.dirname(systemAuth), 'auth.replacement.json');
    fs.writeFileSync(
      replacement,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'renewed-system-token', account_id: 'acct-1' },
      }),
    );
    fs.renameSync(replacement, systemAuth);
    // symlink 跟着原子替换走；建不出 symlink 时留下的独立副本仍停在替换前的内容。
    if (fs.lstatSync(localAuth).isSymbolicLink()) {
      expect(fs.readFileSync(localAuth, 'utf8')).toBe(fs.readFileSync(systemAuth, 'utf8'));
    } else {
      expect(fs.readFileSync(localAuth, 'utf8')).not.toBe(fs.readFileSync(systemAuth, 'utf8'));
    }

    const broadcast = vi.fn();
    adapter.setOnInvalidatedBroadcast(broadcast);
    await expect(
      adapter.invalidate('token_revoked', { credentialGeneration: expiredGeneration }),
    ).resolves.toBeUndefined();
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).not.toHaveProperty('revoked.openai');
    const restartedAdapter = new DesktopCodexAuthAdapter();
    if (!fs.lstatSync(localAuth).isSymbolicLink()) {
      // 没有 symlink 时本地仍是替换前的副本，generation 匹配；清掉后从 system F2 恢复。
      expect(broadcast).toHaveBeenCalledWith('token_revoked', 'system-shared');
      expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
        credentialScope: 'system-shared',
        recoveryOwnerId: 'owner-b',
      });
      await expect(
        restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({
        authenticated: true,
        authSource: 'oauth',
        credentialScope: 'system-shared',
        recoveryRequiredReason: 'token_revoked',
      });
      await restartedAdapter.verifyRecoveryWithAccountRpc(async () => undefined);
      expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
    } else {
      // POSIX symlink 已跟到 F2；F1 迟到 invalidation 不能碰当前凭证或制造恢复态。
      expect(broadcast).not.toHaveBeenCalled();
      expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
      await expect(
        restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({
        authenticated: true,
        authSource: 'oauth',
        credentialScope: 'system-shared',
      });
    }
    await expect(restartedAdapter.getAccessToken()).resolves.toBe('renewed-system-token');
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      legacyClaimOwner: 'owner-a',
      openai: 'owner-b',
    });
  });

  it('preserves a detached Windows credential without copying either direction', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-windows-shared-rotation-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = 'owner-a';
      const home = path.join(root, 'home');
      const systemAuth = path.join(home, '.codex', 'auth.json');
      const codexHome = path.join(h.userDataDir, 'codex-home');
      const localAuth = path.join(codexHome, 'auth.json');
      const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const chmodSpy = vi.spyOn(fs.promises, 'chmod');
      fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(
        systemAuth,
        JSON.stringify({ tokens: { access_token: 'system-f1-token', account_id: 'acct-1' } }),
        { mode: 0o600 },
      );
      fs.linkSync(systemAuth, localAuth);
      fs.mkdirSync(h.userDataDir, { recursive: true });
      fs.writeFileSync(
        bindingFile,
        JSON.stringify({
          openai: 'owner-a',
          selfAuthorized: { openai: 'owner-a' },
          sources: { openai: 'explicit-provider-oauth' },
        }),
      );

      const replacement = path.join(path.dirname(systemAuth), 'auth.f2.json');
      fs.writeFileSync(
        replacement,
        JSON.stringify({ tokens: { access_token: 'system-f2-token', account_id: 'acct-1' } }),
        { mode: 0o600 },
      );
      fs.renameSync(replacement, systemAuth);
      expect(fs.readFileSync(localAuth, 'utf8')).toContain('system-f1-token');
      const systemBeforeReconcile = fs.readFileSync(systemAuth);
      // Windows file IDs can exceed Number.MAX_SAFE_INTEGER.
      const systemStatBeforeReconcile = fs.statSync(systemAuth, { bigint: true });

      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      await expect(
        new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({
        authenticated: true,
        credentialScope: 'instance-isolated',
        credentialDiagnostics: {
          linkType: 'file',
          healthy: true,
          orphanRepair: 'none',
        },
      });

      expect(fs.lstatSync(localAuth).isSymbolicLink()).toBe(false);
      expect(fs.statSync(systemAuth).nlink).toBe(1);
      expect(fs.readFileSync(localAuth, 'utf8')).toContain('system-f1-token');
      expect(fs.readFileSync(localAuth, 'utf8')).not.toContain('system-f2-token');
      const localStat = fs.statSync(localAuth, { bigint: true });
      const systemStatAfterReconcile = fs.statSync(systemAuth, { bigint: true });
      expect({ dev: localStat.dev, ino: localStat.ino }).not.toEqual({
        dev: systemStatAfterReconcile.dev,
        ino: systemStatAfterReconcile.ino,
      });
      expect(fs.readFileSync(systemAuth)).toEqual(systemBeforeReconcile);
      expect({
        dev: systemStatAfterReconcile.dev,
        ino: systemStatAfterReconcile.ino,
        mode: systemStatAfterReconcile.mode,
      }).toEqual({
        dev: systemStatBeforeReconcile.dev,
        ino: systemStatBeforeReconcile.ino,
        mode: systemStatBeforeReconcile.mode,
      });
      expect(chmodSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it('repairs a pre-upgrade POSIX hardlink rotated before provenance migration', async ({ skip }) => {
    if (!canLinkFile) skip();
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-posix-shared-rotation-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = 'owner-a';
      const home = path.join(root, 'home');
      const systemAuth = path.join(home, '.codex', 'auth.json');
      const localAuth = path.join(h.userDataDir, 'codex-home', 'auth.json');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const chmodSpy = vi.spyOn(fs.promises, 'chmod');
      fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
      fs.mkdirSync(path.dirname(localAuth), { recursive: true });
      fs.writeFileSync(
        systemAuth,
        JSON.stringify({ tokens: { access_token: 'system-f1-token', account_id: 'acct-1' } }),
        { mode: 0o600 },
      );
      fs.linkSync(systemAuth, localAuth);
      fs.writeFileSync(
        path.join(h.userDataDir, 'native-provider-auth.json'),
        JSON.stringify({
          openai: 'owner-a',
          selfAuthorized: { openai: 'owner-a' },
          sources: { openai: 'explicit-provider-oauth' },
        }),
      );

      const replacement = path.join(path.dirname(systemAuth), 'auth.f2.json');
      fs.writeFileSync(
        replacement,
        JSON.stringify({ tokens: { access_token: 'system-f2-token', account_id: 'acct-1' } }),
        { mode: 0o600 },
      );
      fs.renameSync(replacement, systemAuth);
      expect(fs.readFileSync(localAuth, 'utf8')).toContain('system-f1-token');
      const systemBeforeReconcile = fs.readFileSync(systemAuth);
      const systemStatBeforeReconcile = fs.statSync(systemAuth);

      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      await expect(
        new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({
        authenticated: true,
        credentialScope: 'system-shared',
        credentialDiagnostics: { linkType: 'symlink', healthy: true, orphanRepair: 'relinked' },
      });

      expect(fs.lstatSync(localAuth).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(localAuth, 'utf8')).toContain('system-f2-token');
      expect(fs.readFileSync(localAuth, 'utf8')).not.toContain('system-f1-token');
      expect(fs.readFileSync(systemAuth)).toEqual(systemBeforeReconcile);
      expect(fs.statSync(systemAuth)).toMatchObject({
        ino: systemStatBeforeReconcile.ino,
        mode: systemStatBeforeReconcile.mode,
      });
      expect(chmodSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it.each([
    { platform: 'darwin', label: 'POSIX' },
    { platform: 'win32', label: 'Windows' },
  ])('preserves a parent-version explicit isolated account on $label', async ({ platform }) => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-legacy-explicit-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = 'owner-a';
      const home = path.join(root, 'home');
      const systemAuth = path.join(home, '.codex', 'auth.json');
      const localAuth = path.join(h.userDataDir, 'codex-home', 'auth.json');
      const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const chmodSpy = vi.spyOn(fs.promises, 'chmod');
      fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
      fs.mkdirSync(path.dirname(localAuth), { recursive: true });
      fs.writeFileSync(
        systemAuth,
        JSON.stringify({ tokens: { access_token: 'system-a-token', account_id: 'account-a' } }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        localAuth,
        JSON.stringify({ tokens: { access_token: 'cindy-b-token', account_id: 'account-b' } }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        bindingFile,
        JSON.stringify({
          openai: 'owner-a',
          selfAuthorized: { openai: 'owner-a' },
          sources: { openai: 'explicit-provider-oauth' },
        }),
      );
      const localBefore = fs.readFileSync(localAuth);
      const localStatBefore = fs.statSync(localAuth);
      const systemBefore = fs.readFileSync(systemAuth);
      const systemStatBefore = fs.statSync(systemAuth);

      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      const adapter = new DesktopCodexAuthAdapter();
      await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
        authenticated: true,
        credentialScope: 'instance-isolated',
      });
      await expect(adapter.getAccessToken()).resolves.toBe('cindy-b-token');

      expect(fs.readFileSync(localAuth)).toEqual(localBefore);
      expect(fs.statSync(localAuth)).toMatchObject({
        ino: localStatBefore.ino,
        mode: localStatBefore.mode,
      });
      expect(fs.readFileSync(systemAuth)).toEqual(systemBefore);
      expect(fs.statSync(systemAuth)).toMatchObject({
        ino: systemStatBefore.ino,
        mode: systemStatBefore.mode,
      });
      expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
        openai: 'owner-a',
        selfAuthorized: { openai: 'owner-a' },
        sources: { openai: 'explicit-provider-oauth' },
        instanceIsolatedCredential: { openai: 'owner-a' },
      });
      expect(chmodSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  async function assertDetachedSharedF1Invalidation(platform: 'darwin' | 'win32'): Promise<void> {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-shared-provenance-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = 'owner-a';
      const home = path.join(root, 'home');
      const systemAuth = path.join(home, '.codex', 'auth.json');
      const codexHome = path.join(h.userDataDir, 'codex-home');
      const localAuth = path.join(codexHome, 'auth.json');
      const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const chmodSpy = vi.spyOn(fs.promises, 'chmod');
      fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(
        systemAuth,
        JSON.stringify({ tokens: { access_token: 'system-f1-token', account_id: 'acct-1' } }),
        { mode: 0o600 },
      );
      fs.linkSync(systemAuth, localAuth);
      fs.writeFileSync(
        bindingFile,
        JSON.stringify({
          openai: 'owner-a',
          selfAuthorized: { openai: 'owner-a' },
          sources: { openai: 'explicit-provider-oauth' },
          sharedSystemCredential: { openai: 'owner-a' },
        }),
      );

      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      const adapter = new DesktopCodexAuthAdapter();
      const f1Fingerprint = currentCodexAuthFileFingerprint(localAuth);
      const f1Generation = adapter.captureCredentialGeneration();
      expect(f1Fingerprint).not.toBeNull();
      expect(f1Generation).not.toBeNull();

      const replacement = path.join(path.dirname(systemAuth), 'auth.f2.json');
      fs.writeFileSync(
        replacement,
        JSON.stringify({ tokens: { access_token: 'system-f2-token', account_id: 'acct-1' } }),
        { mode: 0o600 },
      );
      fs.renameSync(replacement, systemAuth);
      const systemF2Before = fs.readFileSync(systemAuth);
      const systemF2StatBefore = fs.statSync(systemAuth);
      const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
      const broadcast = vi.fn().mockResolvedValue(undefined);
      adapter.setOnLogoutSuccess(onLogoutSuccess);
      adapter.setOnInvalidatedBroadcast(broadcast);

      await expect(
        adapter.invalidate('late_f1_401', { credentialGeneration: f1Generation }),
      ).resolves.toBeUndefined();

      expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
        reason: 'late_f1_401',
        credentialScope: 'system-shared',
        recoveryOwnerId: 'owner-a',
        sha256: f1Fingerprint!.sha256,
      });
      expect(onLogoutSuccess).toHaveBeenCalledOnce();
      expect(broadcast).toHaveBeenCalledWith('late_f1_401', 'system-shared');
      expect(fs.readFileSync(systemAuth)).toEqual(systemF2Before);
      expect(fs.statSync(systemAuth)).toMatchObject({
        ino: systemF2StatBefore.ino,
        mode: systemF2StatBefore.mode,
      });

      const restartedAdapter = new DesktopCodexAuthAdapter();
      await expect(
        restartedAdapter.getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({
        authenticated: true,
        credentialScope: 'system-shared',
        recoveryRequiredReason: 'late_f1_401',
      });
      expectPlatformSharedLink(systemAuth, localAuth);
      await expect(restartedAdapter.getAccessToken()).resolves.toBe('system-f2-token');
      await restartedAdapter.verifyRecoveryWithAccountRpc(async () => undefined);
      expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
      expect(fs.readFileSync(systemAuth)).toEqual(systemF2Before);
      expect(chmodSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  }

  it.skipIf(!canLinkFile)('attributes a detached shared F1 invalidation on POSIX', async () => {
    await assertDetachedSharedF1Invalidation('darwin');
  });

  it.skipIf(!canLinkFile)('attributes a detached shared F1 invalidation on Windows', async () => {
    await assertDetachedSharedF1Invalidation('win32');
  });

  it.skipIf(!canLinkFile)('tracks a consumed symlink target generation until a later system replacement', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-shared-generation-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-b';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'system-f1-token', account_id: 'acct-1' },
      }),
    );
    fs.linkSync(systemAuth, localAuth);
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-b' }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await expect(adapter.getAccessToken()).resolves.toBe('system-f1-token');
    expectPlatformSharedLink(systemAuth, localAuth);

    const f2Replacement = path.join(path.dirname(systemAuth), 'auth.f2.json');
    fs.writeFileSync(
      f2Replacement,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'system-f2-token', account_id: 'acct-1' },
      }),
    );
    fs.renameSync(f2Replacement, systemAuth);
    // Crossing the healthy shared reconcile boundary proves F2 is now the consumed generation.
    await expect(adapter.getAccessToken()).resolves.toBe('system-f2-token');
    const f2Fingerprint = currentCodexAuthFileFingerprint(systemAuth);
    const f2Generation = adapter.captureCredentialGeneration();
    expect(f2Fingerprint).not.toBeNull();
    expect(f2Generation).not.toBeNull();

    await expect(
      adapter.invalidate('token_revoked', { credentialGeneration: f2Generation }),
    ).resolves.toBeUndefined();
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      credentialScope: 'system-shared',
      sha256: f2Fingerprint!.sha256,
    });
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).not.toBeNull();
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: false,
      errorReason: 'token_revoked',
      credentialScope: 'system-shared',
    });
    await expect(adapter.getAccessToken()).resolves.toBeNull();

    const f3Replacement = path.join(path.dirname(systemAuth), 'auth.f3.json');
    fs.writeFileSync(
      f3Replacement,
      JSON.stringify({
        account: { email: 'user@example.test' },
        tokens: { access_token: 'system-f3-token', account_id: 'acct-1' },
      }),
    );
    fs.renameSync(f3Replacement, systemAuth);
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: true,
      authSource: 'oauth',
      credentialScope: 'system-shared',
      recoveryRequiredReason: 'token_revoked',
    });
    await expect(adapter.getAccessToken()).resolves.toBe('system-f3-token');
  });

  it.skipIf(!canLinkFile)('ignores a late shared-host invalidation across lossless Windows file IDs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-host-generation-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-b';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-f1-token', account_id: 'acct-1' } }),
    );
    fs.linkSync(systemAuth, localAuth);
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-b' }));

    const realFstatSync = fs.fstatSync.bind(fs);
    const realStatSync = fs.statSync.bind(fs);
    let exactIno = 9_007_199_254_740_992n;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => ({
      ...realFstatSync(fd, { bigint: true }),
      ino: exactIno,
    })) as typeof fs.fstatSync);
    vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      if (
        typeof options === 'object' &&
        options !== null &&
        'bigint' in options &&
        (options as { bigint?: boolean }).bigint
      ) {
        return realStatSync(target, { bigint: true });
      }
      const stat = realStatSync(target);
      return path.resolve(String(target)) === path.resolve(localAuth)
        ? { ...stat, ino: Number(exactIno) }
        : stat;
    }) as typeof fs.statSync);

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await expect(adapter.getAccessToken()).resolves.toBe('system-f1-token');
    const f1Fingerprint = currentCodexAuthFileFingerprint(localAuth);
    const f1Generation = adapter.captureCredentialGeneration();
    expect(f1Fingerprint).not.toBeNull();
    expect(f1Generation).not.toBeNull();
    expect(JSON.parse(f1Generation!).ino).toBe('9007199254740992');

    const f2Replacement = path.join(path.dirname(systemAuth), 'auth.f2.json');
    fs.writeFileSync(
      f2Replacement,
      JSON.stringify({ tokens: { access_token: 'system-f2-token', account_id: 'acct-1' } }),
    );
    fs.renameSync(f2Replacement, systemAuth);
    exactIno = 9_007_199_254_740_993n;
    expect(Number(9_007_199_254_740_992n)).toBe(Number(exactIno));
    const f2Before = fs.readFileSync(systemAuth);
    const f2StatBefore = fs.statSync(systemAuth);
    const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
    const broadcast = vi.fn().mockResolvedValue(undefined);
    adapter.setOnLogoutSuccess(onLogoutSuccess);
    adapter.setOnInvalidatedBroadcast(broadcast);

    await Promise.all([
      adapter.getState({ credentialMode: 'oauth-bearer' }),
      adapter.getAccessToken(),
    ]);
    await expect(
      adapter.invalidate('late_f1_401', { credentialGeneration: f1Generation }),
    ).resolves.toBeUndefined();

    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
    expect(getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuth)).toBeNull();
    expect(onLogoutSuccess).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: true,
      credentialScope: 'system-shared',
    });
    await expect(adapter.getAccessToken()).resolves.toBe('system-f2-token');
    expect(fs.readFileSync(systemAuth)).toEqual(f2Before);
    const f2StatAfter = fs.statSync(systemAuth);
    expect({ dev: f2StatAfter.dev, ino: f2StatAfter.ino, mode: f2StatAfter.mode }).toEqual({
      dev: f2StatBefore.dev,
      ino: f2StatBefore.ino,
      mode: f2StatBefore.mode,
    });
  });

  it.each([
    { identity: 'same inode', zeroInode: false },
    { identity: 'zero inode', zeroInode: true },
  ])('fails closed when a host credential rotates in place with $identity', async ({
    zeroInode,
  }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-in-place-generation-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-b';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-f1-token', account_id: 'acct-1' } }),
    );
    fs.linkSync(systemAuth, localAuth);
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-b' }));

    if (zeroInode) {
      const realFstatSync = fs.fstatSync.bind(fs);
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => ({
        ...realFstatSync(fd, { bigint: true }),
        ino: 0n,
      })) as typeof fs.fstatSync);
    }

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const f1Generation = adapter.captureCredentialGeneration();
    const f1Stat = fs.statSync(systemAuth);
    expect(f1Generation).not.toBeNull();
    if (zeroInode) expect(JSON.parse(f1Generation!).ino).toBe('0');

    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-f2-token', account_id: 'acct-1' } }),
    );
    const f2Bytes = fs.readFileSync(systemAuth);
    const f2Stat = fs.statSync(systemAuth);
    expect({ dev: f2Stat.dev, ino: f2Stat.ino }).toEqual({ dev: f1Stat.dev, ino: f1Stat.ino });
    const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
    const broadcast = vi.fn().mockResolvedValue(undefined);
    adapter.setOnLogoutSuccess(onLogoutSuccess);
    adapter.setOnInvalidatedBroadcast(broadcast);

    await adapter.invalidate('f2_token_revoked', { credentialGeneration: f1Generation });

    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toMatchObject({
      reason: 'f2_token_revoked',
      credentialScope: 'unknown',
    });
    expect(onLogoutSuccess).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith('f2_token_revoked', 'unknown');
    expect(fs.existsSync(localAuth)).toBe(false);
    expect(fs.readFileSync(systemAuth)).toEqual(f2Bytes);
    const systemAfter = fs.statSync(systemAuth);
    expect({ dev: systemAfter.dev, ino: systemAfter.ino, mode: systemAfter.mode }).toEqual({
      dev: f2Stat.dev,
      ino: f2Stat.ino,
      mode: f2Stat.mode,
    });
    await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
      authenticated: false,
      errorReason: 'f2_token_revoked',
      credentialScope: 'unknown',
    });
    await expect(adapter.getAccessToken()).resolves.toBeNull();
  });

  it('preserves an in-flight Cindy F2 login when an F1 host reports a late invalidation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-stale-host-login-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    const cachePath = path.join(codexHome, 'models_cache.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(h.userDataDir, { recursive: true });
    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'host-f1-token', account_id: 'acct-1' } }),
    );
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-a' }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const f1Generation = adapter.captureCredentialGeneration();
    expect(f1Generation).not.toBeNull();

    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'cindy-f2-token', account_id: 'acct-2' } }),
    );
    const loginFinalizeGate = deferred();
    const loginCallbackEntered = deferred();
    const onLoginSuccess = vi.fn(() => {
      loginCallbackEntered.resolve();
      return loginFinalizeGate.promise;
    });
    const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
    const broadcast = vi.fn().mockResolvedValue(undefined);
    adapter.setOnLoginSuccess(onLoginSuccess);
    adapter.setOnLogoutSuccess(onLogoutSuccess);
    adapter.setOnInvalidatedBroadcast(broadcast);
    const finishSuccessfulCodexLogin = (
      adapter as unknown as {
        finishSuccessfulCodexLogin(): Promise<{ authenticated: boolean; credentialScope?: string }>;
      }
    ).finishSuccessfulCodexLogin.bind(adapter);
    (adapter as unknown as { loginCancellationOpen: boolean }).loginCancellationOpen = true;
    const loginFinalization = finishSuccessfulCodexLogin();
    await Promise.race([loginCallbackEntered.promise, loginFinalization]);
    expect(onLoginSuccess).toHaveBeenCalledOnce();
    fs.writeFileSync(cachePath, JSON.stringify({ models: [{ slug: 'f2-model' }] }));
    const f2Before = fs.readFileSync(localAuth);

    await expect(
      adapter.invalidate('late_f1_401', { credentialGeneration: f1Generation }),
    ).resolves.toBeUndefined();

    expect(fs.readFileSync(localAuth)).toEqual(f2Before);
    expect(fs.existsSync(cachePath)).toBe(true);
    expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
    expect(onLogoutSuccess).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'owner-a',
      selfAuthorized: { openai: 'owner-a' },
      sources: { openai: 'explicit-provider-oauth' },
    });

    loginFinalizeGate.resolve();
    await expect(loginFinalization).resolves.toMatchObject({
      authenticated: true,
      credentialScope: 'instance-isolated',
    });
    await expect(adapter.getAccessToken()).resolves.toBe('cindy-f2-token');
  });

  it.each([
    { platform: 'darwin', label: 'POSIX' },
    { platform: 'win32', label: 'Windows' },
  ])('preserves a tracked login when an F1 host fails during the $label cleanup window', async ({
    platform,
  }) => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-login-cleanup-race-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = 'owner-a';
      const codexHome = path.join(h.userDataDir, 'codex-home');
      const localAuth = path.join(codexHome, 'auth.json');
      const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.mkdirSync(h.userDataDir, { recursive: true });
      fs.writeFileSync(
        localAuth,
        JSON.stringify({ tokens: { access_token: 'host-f1-token', account_id: 'acct-1' } }),
      );
      fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-a' }));

      const { clearCodexAuthBoundaryStateBeforeLogin, DesktopCodexAuthAdapter } = await import(
        '../auth-adapters.js'
      );
      const adapter = new DesktopCodexAuthAdapter();
      const f1Generation = adapter.captureCredentialGeneration();
      expect(f1Generation).not.toBeNull();
      await expect(
        clearCodexAuthBoundaryStateBeforeLogin(codexHome, { forceRemoveAuth: true }),
      ).resolves.toBe(true);
      expect(fs.existsSync(localAuth)).toBe(false);

      const loginGate = deferred<{ authenticated: boolean }>();
      const trackedLogin = { promise: loginGate.promise, cancelled: false };
      const privateState = adapter as unknown as {
        pendingLogin: typeof trackedLogin | null;
        loginCancellationOpen: boolean;
      };
      privateState.pendingLogin = trackedLogin;
      privateState.loginCancellationOpen = true;
      const onLogoutSuccess = vi.fn().mockResolvedValue(undefined);
      const broadcast = vi.fn().mockResolvedValue(undefined);
      const chmodSpy = vi.spyOn(fs.promises, 'chmod');
      adapter.setOnLogoutSuccess(onLogoutSuccess);
      adapter.setOnInvalidatedBroadcast(broadcast);

      const invalidation = adapter.invalidate('late_f1_401', {
        credentialGeneration: f1Generation,
      });
      const f2Bytes = Buffer.from(
        JSON.stringify({ tokens: { access_token: 'cindy-f2-token', account_id: 'acct-2' } }),
      );
      fs.writeFileSync(localAuth, f2Bytes);
      loginGate.resolve({ authenticated: true });
      await expect(invalidation).resolves.toBeUndefined();

      expect(trackedLogin.cancelled).toBe(false);
      expect(fs.readFileSync(localAuth)).toEqual(f2Bytes);
      expect(readInvalidatedSystemCodexAuthMarker(codexHome)).toBeNull();
      expect(onLogoutSuccess).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
      expect(chmodSpy).not.toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
        openai: 'owner-a',
      });
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it('does not apply a stale orphan reconcile after a login writes local auth', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-login-reconcile-race-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const localAuth = path.join(h.userDataDir, 'codex-home', 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(path.dirname(localAuth), { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-a-token', account_id: 'acct-a' } }),
    );

    const originalReadFile = fs.promises.readFile;
    const systemReadStarted = deferred();
    const continueSystemRead = deferred();
    let heldSystemRead = false;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (!heldSystemRead && path.resolve(String(target)) === path.resolve(systemAuth)) {
        heldSystemRead = true;
        systemReadStarted.resolve();
        return continueSystemRead.promise.then(() =>
          (originalReadFile as (...args: unknown[]) => unknown)(target, ...rest),
        );
      }
      return (originalReadFile as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.promises.readFile);

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const reconcile = (
      adapter as unknown as { reconcileWithSystemCodex(): Promise<void> }
    ).reconcileWithSystemCodex.bind(adapter);
    const inFlightReconcile = reconcile();
    await systemReadStarted.promise;

    (adapter as unknown as { loginCancellationOpen: boolean }).loginCancellationOpen = true;
    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'cindy-b-token', account_id: 'acct-b' } }),
    );
    const localBeforeResume = fs.readFileSync(localAuth);
    const systemBeforeResume = fs.readFileSync(systemAuth);
    continueSystemRead.resolve();
    await inFlightReconcile;

    expect(fs.readFileSync(localAuth)).toEqual(localBeforeResume);
    expect(fs.readFileSync(systemAuth)).toEqual(systemBeforeResume);
    expect(fs.lstatSync(localAuth).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(h.userDataDir, 'native-provider-auth.json'))).toBe(false);
  });

  // #9316 / unit: getState must preserve existing Windows standalone auth even
  // without isolated provenance; POSIX retains its existing orphan-repair policy.
  // Run both decisions on every host instead of hiding the Windows assertion in CI.
  describe.each(['win32', 'darwin'] as const)(
    'standalone credential reconciliation (%s)',
    (platform) => {
      it.skipIf(platform === 'darwin' && !canLinkFile)(
        'preserves Windows auth and repairs POSIX orphans',
        async () => {
          vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
          const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-orphan-repair-'));
          dirs.push(root);
          h.userDataDir = path.join(root, 'user-data');
          h.dataOwnerId = 'owner-a';
          const home = path.join(root, 'home');
          const systemAuth = path.join(home, '.codex', 'auth.json');
          const localAuth = path.join(h.userDataDir, 'codex-home', 'auth.json');
          vi.spyOn(os, 'homedir').mockReturnValue(home);
          fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
          fs.mkdirSync(path.dirname(localAuth), { recursive: true });
          fs.writeFileSync(
            systemAuth,
            JSON.stringify({
              tokens: { access_token: 'system-token', account_id: 'system-account' },
            }),
          );
          fs.writeFileSync(
            localAuth,
            JSON.stringify({ tokens: { access_token: 'orphan-token', account_id: 'old-account' } }),
          );
          fs.writeFileSync(
            path.join(h.userDataDir, 'native-provider-auth.json'),
            JSON.stringify({
              openai: 'owner-a',
              sources: { openai: 'native-harness-inherited' },
            }),
          );

          const localBefore = fs.readFileSync(localAuth);
          const localInode = fs.statSync(localAuth).ino;
          const systemBefore = fs.readFileSync(systemAuth);
          const systemInode = fs.statSync(systemAuth).ino;
          const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
          const adapter = new DesktopCodexAuthAdapter();
          const state = await adapter.getState({ credentialMode: 'oauth-bearer' });

          if (platform === 'win32') {
            expect(state).toMatchObject({
              authenticated: true,
              credentialScope: 'unknown',
              credentialDiagnostics: { linkType: 'file', healthy: false, orphanRepair: 'none' },
            });
            expect(fs.readFileSync(localAuth)).toEqual(localBefore);
            expect(fs.statSync(localAuth).ino).toBe(localInode);
            await expect(adapter.getAccessToken()).resolves.toBe('orphan-token');
          } else {
            expect(state).toMatchObject({
              authenticated: true,
              credentialScope: 'system-shared',
              credentialDiagnostics: {
                linkType: 'symlink',
                healthy: true,
                orphanRepair: 'relinked',
              },
            });
            expectPlatformSharedLink(systemAuth, localAuth);
            expect(fs.readFileSync(localAuth, 'utf8')).toContain('system-token');
          }
          expect(fs.readFileSync(systemAuth)).toEqual(systemBefore);
          expect(fs.statSync(systemAuth).ino).toBe(systemInode);
        },
      );
    },
  );

  it('preserves explicit isolated auth across owner A to B to A without exposing it to B', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-isolated-preserve-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const localAuth = path.join(h.userDataDir, 'codex-home', 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(path.dirname(localAuth), { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-token', account_id: 'system-account' } }),
    );
    fs.writeFileSync(
      localAuth,
      JSON.stringify({ tokens: { access_token: 'isolated-token', account_id: 'other-account' } }),
    );
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({
        openai: 'owner-a',
        selfAuthorized: { openai: 'owner-a' },
        sources: { openai: 'explicit-provider-oauth' },
        instanceIsolatedCredential: { openai: 'owner-a' },
      }),
    );

    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const ownerAAdapter = new DesktopCodexAuthAdapter();
    const state = await ownerAAdapter.getState({ credentialMode: 'oauth-bearer' });

    expect(state).toMatchObject({
      authenticated: true,
      credentialScope: 'instance-isolated',
      credentialDiagnostics: {
        linkType: 'file',
        healthy: true,
        orphanRepair: 'none',
      },
    });
    expect(fs.lstatSync(localAuth).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(localAuth, 'utf8')).toContain('isolated-token');
    await expect(ownerAAdapter.getAccessToken()).resolves.toBe('isolated-token');

    const localBeforeSwitch = fs.readFileSync(localAuth);
    const systemBeforeSwitch = fs.readFileSync(systemAuth);
    const systemStatBeforeSwitch = fs.statSync(systemAuth);
    h.dataOwnerId = 'owner-b';
    h.sessionGeneration += 1;
    const ownerBAdapter = new DesktopCodexAuthAdapter();

    await expect(ownerBAdapter.getState()).resolves.toEqual({
      authenticated: false,
      errorReason: 'oauth_not_bound',
    });
    await expect(ownerBAdapter.getAccessToken()).resolves.toBeNull();
    expect(fs.readFileSync(localAuth)).toEqual(localBeforeSwitch);
    expect(fs.readFileSync(systemAuth)).toEqual(systemBeforeSwitch);
    expect(fs.statSync(systemAuth).ino).toBe(systemStatBeforeSwitch.ino);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'owner-a',
      selfAuthorized: { openai: 'owner-a' },
      sources: { openai: 'explicit-provider-oauth' },
    });

    h.dataOwnerId = 'owner-a';
    h.sessionGeneration += 1;
    const restoredOwnerAAdapter = new DesktopCodexAuthAdapter();
    await expect(
      restoredOwnerAAdapter.getState({ credentialMode: 'oauth-bearer' }),
    ).resolves.toMatchObject({
      authenticated: true,
      credentialScope: 'instance-isolated',
    });
    await expect(restoredOwnerAAdapter.getAccessToken()).resolves.toBe('isolated-token');
    expect(fs.readFileSync(localAuth)).toEqual(localBeforeSwitch);
  });

  it('real token invalidation still surfaces its reason when no replacement local credential exists', () => {
    const { codexHome, systemAuth, localAuth } = fixture();
    writeInvalidatedSystemCodexAuthMarker(
      codexHome,
      systemAuth,
      'token_invalidated',
      localAuth,
      'system-shared',
    );

    expect(restoreInvalidationStateOnStartup(codexHome, systemAuth, localAuth)).toEqual({
      suppressReconcile: true,
      invalidatedReason: 'token_invalidated',
      credentialScope: 'system-shared',
    });
  });

  // #9316: 其它 profile 的硬链接由该 profile 自己迁移。当前实例不能通过替换
  // 系统 inode 拆链,否则可能覆盖原生刷新或撤销登出。
  it('共享已是 symlink 时不替换系统文件或改动另一个 profile 的旧硬链接', async ({ skip }) => {
    if (!canLinkFile) skip();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-residual-hardlink-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const localAuth = path.join(h.userDataDir, 'codex-home', 'auth.json');
    const otherProfile = path.join(root, 'other-profile', 'auth.json');
    const bindingFile = path.join(h.userDataDir, 'native-provider-auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(path.dirname(localAuth), { recursive: true });
    fs.mkdirSync(path.dirname(otherProfile), { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'system-f1-token', account_id: 'acct-1' } }),
      { mode: 0o600 },
    );
    fs.symlinkSync(systemAuth, localAuth, 'file');
    fs.linkSync(systemAuth, otherProfile);
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({
        openai: 'owner-a',
        selfAuthorized: { openai: 'owner-a' },
        sources: { openai: 'explicit-provider-oauth' },
      }),
    );
    expect(fs.statSync(systemAuth).nlink).toBe(2);

    const originalSystem = fs.statSync(systemAuth, { bigint: true });
    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    const first = await adapter.getState({ credentialMode: 'oauth-bearer' });
    // 诊断如实保留其它 profile 的链接数。
    expect(first.credentialDiagnostics?.systemAuthLinkCount).toBe(2);

    const second = await adapter.getState({ credentialMode: 'oauth-bearer' });
    // 重复对账也不改写系统文件或另一个 profile。
    expect(second.credentialDiagnostics?.systemAuthLinkCount).toBe(2);
    expect(fs.statSync(systemAuth).nlink).toBe(2);
    expect(fs.statSync(systemAuth, { bigint: true }).ino).toBe(originalSystem.ino);
    expect(fs.readFileSync(otherProfile)).toEqual(fs.readFileSync(systemAuth));
    expect(fs.readFileSync(systemAuth, 'utf8')).toContain('system-f1-token');
  });
});


describe('local Codex account display identity', () => {
  it.each([
    { legacyEmail: undefined, jwt: true, expected: 'local@example.test' },
    { legacyEmail: 'legacy@example.test', jwt: true, expected: 'legacy@example.test' },
    { legacyEmail: undefined, jwt: false, expected: undefined },
  ])('reads safe identity without changing authentication ($expected)', async ({ legacyEmail, jwt, expected }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-local-account-display-'));
    dirs.push(root);
    h.userDataDir = root;
    h.dataOwnerId = 'display-owner';
    const home = path.join(root, 'codex-home');
    fs.mkdirSync(home, { recursive: true });
    const claims = Buffer.from(JSON.stringify({ sub: 'subject', email: 'local@example.test' })).toString('base64url');
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
      account: legacyEmail ? { email: legacyEmail } : undefined,
      tokens: { access_token: 'fixture-access', account_id: 'fixture-account', id_token: jwt ? `header.${claims}.signature` : 'invalid' },
    }));
    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    vi.spyOn(adapter, 'hasCodexOAuthLoginReadOnly').mockReturnValue(true);
    const result = await adapter.readAccountPresentationState();
    expect(result).toMatchObject({ authenticated: true, authSource: 'oauth' });
    expect(result.identity).toBe(expected);
    expect(JSON.stringify(result)).not.toContain('fixture-access');
    expect(JSON.stringify(result)).not.toContain('signature');
  });
});

describe('deferred Codex OAuth dispatch proof', () => {
  it('matches the real HTTP reader account contract without widening workspace identity', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-http-account-proof-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'data');
    h.dataOwnerId = 'http-reader-owner';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
    const home = path.join(h.userDataDir, 'codex-home');
    fs.mkdirSync(home, { recursive: true });
    const authPath = path.join(home, 'auth.json');
    const accessToken = idToken({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'same-user' });
    const workspaceToken = (workspace: string) => idToken({
      sub: 'same-user', 'https://api.openai.com/auth': { chatgpt_account_id: workspace },
    });
    const write = (tokens: { account_id?: string; id_token?: string }) => {
      const raw = JSON.stringify({ tokens: { access_token: accessToken, ...tokens } });
      fs.writeFileSync(authPath, raw);
      return raw;
    };
    const { bindNativeProviderAuth } = await import('../nativeProviderAuthBinding.js');
    const { desktopCodexAuthAdapter: adapter } = await import('../auth-adapters.js');
    const reader = await import('../anthropic-responses-bridge-host.js');
    const proxy = await import('../codex-proxy-host.desktop.js');
    proxy.setCodexSubagentOAuthReader(reader.getChatgptBridgeAuthForDispatch);
    proxy.registerComposed('http-parent', 'http-parent-thread', 'fixture', {
      subagentRoute: { providerId: 'openai', catalogModel: 'gpt-5.4', reasoningEffort: 'high' },
    });
    const transform = proxy.createModelRoutingTransform('env-key', []);
    const context = { reqId: 1, method: 'POST', url: '/responses', headers: {
      'thread-id': 'http-child', 'x-openai-subagent': 'collab_spawn',
      'x-codex-parent-thread-id': 'http-parent-thread',
    } };
    try {
      for (const { tokens, header, workspace } of [
        { tokens: { account_id: 'explicit', id_token: workspaceToken('other') }, header: 'explicit', workspace: 'explicit' },
        { tokens: { id_token: workspaceToken('workspace-a') }, header: 'workspace-a', workspace: 'workspace-a' },
        { tokens: { id_token: idToken({ sub: 'same-user' }) }, header: 'same-user', workspace: null },
        { tokens: { id_token: idToken({}) }, header: null, workspace: null },
        { tokens: {}, header: null, workspace: null },
      ]) {
        const raw = write(tokens);
        bindNativeProviderAuth('openai', { instanceIsolated: true });
        reader.clearChatgptBridgeCredentialCache();
        expect((await reader.getChatgptBridgeAuth()).accountId).toBe(header);
        await expect(adapter.getAccountId()).resolves.toBe(workspace);
        const auth = await reader.getChatgptBridgeAuthForDispatch();
        expect(auth.accountId).toBe(header);
        expect(auth.canDispatch()).toBe(true);
        const decision = await transform({ model: 'gpt-5.4' }, context);
        expect(decision?.headerOverride?.authorization).toBe(`Bearer ${accessToken}`);
        expect(decision?.headerOverride?.['chatgpt-account-id'] ?? null).toBe(header);
        if (header === null) expect(decision?.headerDelete).toContain('chatgpt-account-id');
        expect(decision?.dispatchGenerationValid?.()).toBe(true);
        expect(fs.readFileSync(authPath, 'utf8')).toBe(raw);
      }

      // Same subject AND access token: only the workspace changes. Do not clear
      // the reader cache; the stale HTTP identity must fail proof and be reread.
      write({ id_token: workspaceToken('workspace-a') });
      const a = await reader.getChatgptBridgeAuthForDispatch();
      const oldDecision = await transform({ model: 'gpt-5.4' }, context);
      write({ id_token: workspaceToken('workspace-b') });
      expect(a.canDispatch()).toBe(false);
      expect(oldDecision?.dispatchGenerationValid?.()).toBe(false);
      const b = await reader.getChatgptBridgeAuthForDispatch();
      expect(b.accountId).toBe('workspace-b');
      expect(b.canDispatch()).toBe(true);
      const nextDecision = await transform({ model: 'gpt-5.4' }, context);
      expect(nextDecision?.headerOverride?.['chatgpt-account-id']).toBe('workspace-b');
      expect(nextDecision?.dispatchGenerationValid?.()).toBe(true);
      proxy.unregister('http-parent');
      expect(nextDecision?.dispatchGenerationValid?.()).toBe(false);
    } finally {
      proxy.unregister('http-parent');
      reader.clearChatgptBridgeCredentialCache();
    }
  });

  it('binds an independent account child to its real credential and authorization record', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-multi-reader-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'data');
    h.dataOwnerId = 'reader-owner';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
    const { buildUserProvider } = await import('@cindy/model-providers');
    const catalog = await import('../active-catalog.js');
    catalog.setCustomProviders([buildUserProvider({
      id: 'openai-child', name: 'Synthetic child account', auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [{ id: 'gpt-5.4', name: 'Fixture' }] } },
    })]);
    const accounts = await import('../codex-account-auth.desktop.js');
    const home = accounts.codexAccountHome('openai-child');
    fs.mkdirSync(home, { recursive: true });
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const write = (account: string) => {
      const raw = JSON.stringify({ tokens: { access_token: idToken({ exp: expiry, sub: account }), account_id: account } });
      fs.writeFileSync(path.join(home, 'auth.json'), raw);
      fs.writeFileSync(path.join(home, 'account.json'), JSON.stringify(accounts.parseCodexAccountIdentity(raw)));
    };
    const reader = await import('../anthropic-responses-bridge-host.js');
    const proxy = await import('../codex-proxy-host.desktop.js');
    const routes = await import('../provider-route.js');
    write('synthetic-a');
    proxy.setCodexSubagentOAuthReader(reader.getChatgptBridgeAuthForDispatch);
    proxy.registerComposed('multi-parent', 'multi-parent-thread', 'fixture', {
      subagentRoute: { providerId: 'openai-child', catalogModel: 'gpt-5.4', reasoningEffort: 'high' },
    });
    const transform = proxy.createModelRoutingTransform('env-key', []);
    const context = { reqId: 1, method: 'POST', url: '/responses', headers: {
      'thread-id': 'multi-child', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'multi-parent-thread',
    } };
    try {
      const first = await transform({ model: 'gpt-5.4' }, context);
      expect(first?.headerOverride?.['chatgpt-account-id']).toBe('synthetic-a');
      expect(first?.dispatchGenerationValid?.()).toBe(true);
      write('synthetic-b');
      expect(first?.dispatchGenerationValid?.()).toBe(false);
      const next = await transform({ model: 'gpt-5.4' }, context);
      expect(next?.headerOverride?.['chatgpt-account-id']).toBe('synthetic-b');
      expect(next?.dispatchGenerationValid?.()).toBe(true);
      const finish = routes.beginProviderRouteMutation('openai-child');
      expect(next?.dispatchGenerationValid?.()).toBe(false);
      finish.commit(); finish();
      expect(next?.dispatchGenerationValid?.()).toBe(false);
      const current = await reader.getChatgptBridgeAuthForDispatch('openai-child');
      await accounts.invalidateCodexAccount('openai-child', 'synthetic-invalidated', current.accessToken);
      expect(current.canDispatch()).toBe(false);
      await expect(reader.getChatgptBridgeAuthForDispatch('openai-child')).rejects.toThrow();
    } finally {
      proxy.unregister('multi-parent');
      catalog.setCustomProviders([]);
    }
  });

  it('reads and freezes the real bridge credential across same-owner account replacement', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-reader-proof-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'data');
    h.dataOwnerId = 'reader-owner';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const fixtureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const token = (account: string) => idToken({ exp: fixtureExpiry, sub: account });
    const write = (account: string) => fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: token(account), account_id: account } }));
    const { bindNativeProviderAuth } = await import('../nativeProviderAuthBinding.js');
    write('account-a');
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    const reader = await import('../anthropic-responses-bridge-host.js');
    reader.clearChatgptBridgeCredentialCache();
    const a = await reader.getChatgptBridgeAuthForDispatch();
    expect(a.accountId).toBe('account-a');
    expect(a.canDispatch()).toBe(true);
    const proxy = await import('../codex-proxy-host.desktop.js');
    proxy.setCodexSubagentOAuthReader(reader.getChatgptBridgeAuthForDispatch);
    proxy.registerComposed('reader-parent', 'reader-parent-thread', 'fixture', {
      subagentRoute: { providerId: 'openai', catalogModel: 'gpt-5.4', reasoningEffort: 'high' },
    });
    const transform = proxy.createModelRoutingTransform('provider-oauth', []);
    const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: {
      'thread-id': 'reader-child', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'reader-parent-thread',
    } };
    const oldDecision = await transform({ model: 'gpt-5.4' }, ctx);
    expect(oldDecision?.headerOverride).toMatchObject({ 'chatgpt-account-id': 'account-a' });
    expect(oldDecision?.dispatchGenerationValid?.()).toBe(true);
    write('account-b');
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    expect(a.canDispatch()).toBe(false);
    expect(oldDecision?.dispatchGenerationValid?.()).toBe(false);
    const nextDecision = await transform({ model: 'gpt-5.4' }, ctx);
    expect(nextDecision?.headerOverride).toMatchObject({ 'chatgpt-account-id': 'account-b' });
    const b = await reader.getChatgptBridgeAuthForDispatch();
    expect(b.accountId).toBe('account-b');
    expect(b.accessToken).toBe(token('account-b'));
    expect(b.canDispatch()).toBe(true);
    const { desktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const { createAnthropicCompatProxy, createEncryptedContentRecoveryRule } = await import('@cindy/anthropic-compat-proxy');
    let childRequests = 0;
    const upstream = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (JSON.parse(body).model === 'api-parent') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      childRequests++;
      await desktopCodexAuthAdapter.invalidate('token_revoked', { credentialAttribution: 'unproven' });
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: {
        message: 'Encrypted content gAAA... could not be decrypted or parsed.', code: 'invalid_encrypted_content',
      } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const forwarding = await createAnthropicCompatProxy({
      upstream: endpoint, transformRequest: [],
      routingTransform: (body) => (body as { model?: string }).model === 'api-parent'
        ? null : { ...nextDecision, upstreamOverride: endpoint },
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });
    try {
      const send = (model: string) => fetch(`${forwarding.url}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input: [{ type: 'reasoning', encrypted_content: 'gAAA-fixture' }] }) });
      const rejected = await send('gpt-5.4');
      expect(rejected.status).toBe(503);
      await rejected.text();
      expect(childRequests).toBe(1);
      const parent = await send('api-parent');
      expect(parent.status).toBe(200);
      await parent.text();
    } finally {
      await forwarding.dispose();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    expect(b.canDispatch()).toBe(false);
    expect(nextDecision?.dispatchGenerationValid?.()).toBe(false);
    proxy.unregister('reader-parent');
    await expect(reader.getChatgptBridgeAuthForDispatch()).rejects.toThrow();
    reader.clearChatgptBridgeCredentialCache();
  });

  it('rejects same-owner account replacement and logout/relogin without reviving an old decision', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-dispatch-proof-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'data');
    h.dataOwnerId = 'same-owner';
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
    const codexHome = path.join(h.userDataDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const authPath = path.join(codexHome, 'auth.json');
    const write = (token: string, account: string) => fs.writeFileSync(authPath, JSON.stringify({ tokens: { access_token: token, account_id: account } }));
    const { bindNativeProviderAuth, unbindNativeProviderAuth } = await import('../nativeProviderAuthBinding.js');
    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    write('synthetic-a', 'account-a');
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    const adapter = new DesktopCodexAuthAdapter();
    const a = adapter.captureOAuthDispatchProof('synthetic-a', 'account-a');
    expect(a?.()).toBe(true);
    write('synthetic-b', 'account-b');
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    expect(a?.()).toBe(false);
    expect(adapter.captureOAuthDispatchProof('synthetic-a', 'account-a')).toBeNull();
    const b = adapter.captureOAuthDispatchProof('synthetic-b', 'account-b');
    expect(b?.()).toBe(true);
    unbindNativeProviderAuth('openai');
    expect(b?.()).toBe(false);
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    expect(b?.()).toBe(false);
    expect(adapter.captureOAuthDispatchProof('synthetic-b', 'account-b')?.()).toBe(true);
    await adapter.invalidate('token_revoked', { credentialAttribution: 'unproven' });
    expect(adapter.captureOAuthDispatchProof('synthetic-b', 'account-b')).toBeNull();
  });
});

// #9316: real adapter entry, fake CLI/OS boundaries. Denied symlinks may fall
// back only when OAuth writes are allowed and the credential is independent.
// Dev, failed unlink, and a new alias during setup failed before the gate fix.
// Unit tier: assert child launch/refusal and native bytes, without real waits.
it.each([
  'missing',
  'disconnected',
  'hardlink',
  'hardlink-without-account',
  'file',
  'dev',
  'hardlink-locked',
  'late-hardlink',
] as const)(
  'Windows without symlink privilege enforces the independent OAuth boundary (local=%s)',
  async (initial) => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-independent-oauth-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'data');
      h.dataOwnerId = 'owner-a';
      const home = path.join(root, 'home');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const systemAuth = path.join(home, '.codex', 'auth.json');
      const localAuth = path.join(h.userDataDir, 'codex-home', 'auth.json');
      fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
      fs.mkdirSync(path.dirname(localAuth), { recursive: true });
      const credential = JSON.stringify({
        tokens: {
          access_token: 'fake-native',
          account_id: initial === 'hardlink-without-account' ? undefined : 'native',
        },
      });
      fs.writeFileSync(systemAuth, credential);
      const before = fs.statSync(systemAuth, { bigint: true });
      if (initial.startsWith('hardlink')) fs.linkSync(systemAuth, localAuth);
      if (initial === 'file') fs.writeFileSync(localAuth, 'existing-independent-credential');
      if (initial === 'dev') h.isPackaged = false;
      if (initial === 'hardlink-locked') {
        const unlink = fs.unlinkSync;
        vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
          if (String(file) === localAuth)
            throw Object.assign(new Error('locked'), { code: 'EBUSY' });
          return unlink(file);
        });
      }
      vi.spyOn(fs.promises, 'symlink').mockRejectedValue(
        Object.assign(new Error('denied'), { code: 'EPERM' }),
      );
      const copy = vi.spyOn(fs.promises, 'copyFile');
      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      if (initial === 'disconnected') {
        expect(writeInvalidatedSystemCodexAuthMarker(
          path.dirname(localAuth), systemAuth, CODEX_USER_DISCONNECT_REASON, localAuth,
        )).toBe(true);
      }
      const adapter = new DesktopCodexAuthAdapter();
      const state = await adapter.getState({ credentialMode: 'oauth-bearer' });
      if (initial === 'disconnected') {
        expect(state).toMatchObject({ authenticated: false, errorReason: CODEX_USER_DISCONNECT_REASON });
      }
      if (initial === 'file')
        expect(fs.readFileSync(localAuth, 'utf8')).toBe('existing-independent-credential');
      else expect(fs.existsSync(localAuth)).toBe(initial === 'hardlink-locked');
      expect(fs.statSync(systemAuth).nlink).toBe(initial === 'hardlink-locked' ? 2 : 1);
      vi.spyOn(adapter, 'ensureGlobalCodexAssets').mockImplementation(async () => {
        if (initial === 'late-hardlink') fs.linkSync(systemAuth, localAuth);
        return true;
      });
      const binaryPath = path.join(root, 'fake-codex.exe');
      vi.spyOn(binaries, 'getCachedBinaryStatus').mockReturnValue({
        binaryReady: true,
        binaryPath,
      } as ReturnType<typeof binaries.getCachedBinaryStatus>);
      vi.spyOn(binaries, 'isVettedAgentBinaryPath').mockReturnValue(true);
      const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
        });
        queueMicrotask(() => {
          fs.writeFileSync(
            localAuth,
            JSON.stringify({
              tokens: { access_token: 'fake-independent', account_id: 'independent' },
            }),
          );
          child.emit('exit', 0);
        });
        return child as childProcess.ChildProcess;
      });
      if (initial === 'dev' || initial === 'hardlink-locked' || initial === 'late-hardlink') {
        await expect(adapter.triggerLogin({ mode: 'local' })).resolves.toMatchObject({
          authenticated: false,
          errorReason: initial === 'dev' ? 'dev_oauth_write_blocked' : 'local_auth_unavailable',
          ...(initial === 'dev' ? { oauthWritesBlocked: true } : {}),
        });
        expect(spawn).not.toHaveBeenCalled();
        expect(copy).not.toHaveBeenCalled();
        expect(fs.readFileSync(systemAuth, 'utf8')).toBe(credential);
        expect(fs.statSync(systemAuth, { bigint: true }).ino).toBe(before.ino);
        return;
      }
      await expect(adapter.triggerLogin({ mode: 'local' })).resolves.toMatchObject({
        authenticated: true,
        credentialScope: 'instance-isolated',
      });
      await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
        authenticated: true, authSource: 'oauth',
      });
      expect(spawn).toHaveBeenCalledWith(
        binaryPath,
        ['login'],
        expect.objectContaining({
          env: expect.objectContaining({ CODEX_HOME: path.dirname(localAuth) }),
        }),
      );
      expect(copy).not.toHaveBeenCalled();
      expect(fs.readFileSync(systemAuth, 'utf8')).toBe(credential);
      expect(fs.statSync(systemAuth, { bigint: true }).ino).toBe(before.ino);
      // A later native refresh/logout must neither overwrite the independent login
      // nor be undone by a subsequent background reconcile.
      fs.writeFileSync(
        systemAuth,
        JSON.stringify({ tokens: { access_token: 'fake-native-new', account_id: 'native' } }),
      );
      await adapter.getState({ credentialMode: 'oauth-bearer' });
      fs.unlinkSync(systemAuth);
      await adapter.getState({ credentialMode: 'oauth-bearer' });
      expect(fs.existsSync(systemAuth)).toBe(false);
      expect(fs.readFileSync(localAuth, 'utf8')).toContain('fake-independent');
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  },
);

describe('Codex 系统凭证备份与旧硬链接 (#9316 review)', () => {
  it('系统凭证缺失时保留旧备份,但不自动恢复登录', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-swap-recovery-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    const home = path.join(root, 'home');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const systemAuth = path.join(home, '.codex', 'auth.json');
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'recovered-token' } }));
    // 模拟上一次替换崩在窗口里:旧目标被挪到备份名,新凭证还没发布 —— 同一次调用的
    // sidecar 还在,配对才是「崩在发布之前」的凭据(#9316 review)。
    const backup = `${systemAuth}.4242.0.swapbak`;
    const sidecar = `${systemAuth}.4242.0.copytmp`;
    fs.renameSync(systemAuth, backup);
    fs.writeFileSync(sidecar, JSON.stringify({ tokens: { access_token: 'recovered-token' } }));

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    // 对账后续步骤(读账号、建共享链接等)在本机环境可能走不通,不影响这里断言的恢复。
    await adapter.getState({ credentialMode: 'oauth-bearer' }).catch(() => undefined);

    expect(fs.existsSync(systemAuth)).toBe(false);
    expect(JSON.parse(fs.readFileSync(backup, 'utf8')).tokens.access_token).toBe('recovered-token');
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.existsSync(sidecar)).toBe(true);
  });

  it('系统凭证缺失且没有备份时不凭空造出登录态', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-swap-recovery-none-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    const home = path.join(root, 'home');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const systemAuth = path.join(home, '.codex', 'auth.json');
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    await adapter.getState({ credentialMode: 'oauth-bearer' }).catch(() => undefined);

    expect(fs.existsSync(systemAuth)).toBe(false);
  });

  // #9316 / unit: directory aliases are the same entry, not removable hardlinks.
  // Cover login, background reconciliation and invalidation through public entries.
  it.each(['win32', 'darwin'] as const)(
    'preserves native auth through a directory alias (%s)',
    async (platform) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-directory-alias-'));
      dirs.push(root);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = 'owner-a';
      const home = path.join(root, 'home');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const systemAuth = path.join(home, '.codex', 'auth.json');
      const codexHome = path.join(h.userDataDir, 'codex-home');
      fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
      fs.mkdirSync(h.userDataDir, { recursive: true });
      fs.symlinkSync(path.dirname(systemAuth), codexHome, 'junction');
      const bytes = JSON.stringify({ tokens: { access_token: 'alias-token', account_id: 'acct-1' } });
      fs.writeFileSync(systemAuth, bytes);
      const before = fs.statSync(systemAuth, { bigint: true });
      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      const adapter = new DesktopCodexAuthAdapter();
      await expect(adapter.triggerLogin({ mode: 'local' })).resolves.toMatchObject({
        authenticated: true,
        credentialScope: 'system-shared',
      });
      await expect(adapter.getState({ credentialMode: 'oauth-bearer' })).resolves.toMatchObject({
        authenticated: true,
      });
      await expect(adapter.getAccessToken()).resolves.toBe('alias-token');
      await adapter.invalidate('token_revoked');
      await expect(adapter.getAccessToken()).resolves.toBeNull();
      expect(fs.readFileSync(systemAuth, 'utf8')).toBe(bytes);
      expect(fs.lstatSync(systemAuth).isSymbolicLink()).toBe(false);
      expect(fs.statSync(systemAuth, { bigint: true })).toMatchObject({
        ino: before.ino,
        nlink: before.nlink,
      });
    },
  );

  // 升级前的 profile 把本地这份硬链到系统凭证(nlink=2)。durable disconnect 期间对账被
  // 抑制,硬链一直没迁移;本地登录若只凭「身份相同」就短路,会跳过残留硬链清理 ——
  // 登录报 system-shared,Codex 0.165+ 却因为 nlink>1 存不住新 token(#9316 review)。
  it.skipIf(!canLinkFile)('本地登录把升级前的存量硬链拆掉,不再报 system-shared 却存不住凭证', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-legacy-hardlink-login-'));
    dirs.push(root);
    h.userDataDir = path.join(root, 'user-data');
    h.dataOwnerId = 'owner-a';
    const home = path.join(root, 'home');
    const systemAuth = path.join(home, '.codex', 'auth.json');
    const codexHome = path.join(h.userDataDir, 'codex-home');
    const localAuth = path.join(codexHome, 'auth.json');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      systemAuth,
      JSON.stringify({ tokens: { access_token: 'legacy-token', account_id: 'acct-1' } }),
    );
    fs.linkSync(systemAuth, localAuth);
    expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(2n);
    // durable disconnect 抑制着对账:存量硬链因此一直没被迁移。
    expect(
      writeInvalidatedSystemCodexAuthMarker(
        codexHome,
        systemAuth,
        CODEX_USER_DISCONNECT_REASON,
        localAuth,
      ),
    ).toBe(true);

    const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
    const adapter = new DesktopCodexAuthAdapter();
    // Credential lifecycle only; asset preparation is covered in authAssetPreparation.test.ts.
    vi.spyOn(adapter, 'ensureGlobalCodexAssets').mockResolvedValue(true);
    await expect(adapter.triggerLogin({ mode: 'local' })).resolves.toMatchObject({
      authenticated: true,
    });

    expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(1n);
    // 拆链后本地这份不再与系统凭证共用 inode(换成新 inode 或改成软链),内容仍可用 ——
    // 登录读的是系统凭证。
    expect(fs.lstatSync(localAuth, { bigint: true }).ino).not.toBe(
      fs.statSync(systemAuth, { bigint: true }).ino,
    );
    expect(JSON.parse(fs.readFileSync(localAuth, 'utf8')).tokens.access_token).toBe(
      JSON.parse(fs.readFileSync(systemAuth, 'utf8')).tokens.access_token,
    );
    expect(fs.existsSync(getCodexAuthInvalidationMarkerPath(codexHome))).toBe(false);
  });

  /*
   * 测试价值
   * - 生产入口：DesktopCodexAuthAdapter.warmUp / getState / logout。
   * - 规则依据：docs/dev-rules/credentials-and-local-storage.md（只移除当前 Cindy 实例已作废的
   *   硬链接别名，不改写 ~/.codex/auth.json 字节与 inode；unproven 标记保持非破坏）。
   * - 最小失败输入：存量硬链（nlink=2）配 durable disconnect 或已归因服务端作废标记后仅启动/读状态，
   *   或对未迁移的存量硬链直接执行显式 logout（用户在原生 Codex CLI/App 重登而不在 Cindy 点登录）。
   * - tier：unit（临时目录真实文件链接，无子进程与网络）。
   */
  it(
    '对账被抑制或显式断开时拆掉当前 profile 的存量硬链,避免永久卡死原生 Codex 登录保存',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-codex-suppressed-hardlink-'));
      dirs.push(root);
      h.dataOwnerId = 'owner-a';
      const home = path.join(root, 'home');
      const systemAuth = path.join(home, '.codex', 'auth.json');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
      const systemBytes = JSON.stringify({
        tokens: { access_token: 'legacy-token', account_id: 'acct-1' },
      });
      fs.writeFileSync(systemAuth, systemBytes);
      const systemBefore = fs.statSync(systemAuth, { bigint: true });
      const { DesktopCodexAuthAdapter } = await import('../auth-adapters.js');
      const { writeUnprovenCodexAuthSuppressionMarker } = await import(
        '../codex-auth-invalidation.js'
      );

      // 1. durable disconnect 期间启动/读状态：拆掉当前 profile 硬链（nlink 回到 1），仍保持断开。
      h.userDataDir = path.join(root, 'user-data-disconnected');
      const disconnectedHome = path.join(h.userDataDir, 'codex-home');
      const disconnectedAuth = path.join(disconnectedHome, 'auth.json');
      fs.mkdirSync(disconnectedHome, { recursive: true });
      fs.linkSync(systemAuth, disconnectedAuth);
      expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(2n);
      expect(
        writeInvalidatedSystemCodexAuthMarker(
          disconnectedHome,
          systemAuth,
          CODEX_USER_DISCONNECT_REASON,
          disconnectedAuth,
        ),
      ).toBe(true);
      await expect(
        new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({ authenticated: false, errorReason: CODEX_USER_DISCONNECT_REASON });
      expect(fs.existsSync(disconnectedAuth)).toBe(false);
      expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(1n);

      // 2. 已归因服务端作废标记期间读状态（例如锁释放后重启）：拆掉残留硬链，解锁原生 Codex 重登死锁。
      h.userDataDir = path.join(root, 'user-data-invalidated');
      const invalidatedHome = path.join(h.userDataDir, 'codex-home');
      const invalidatedAuth = path.join(invalidatedHome, 'auth.json');
      fs.mkdirSync(invalidatedHome, { recursive: true });
      fs.linkSync(systemAuth, invalidatedAuth);
      expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(2n);
      expect(
        writeInvalidatedSystemCodexAuthMarker(
          invalidatedHome,
          systemAuth,
          'token_revoked',
          invalidatedAuth,
          'system-shared',
          'owner-a',
        ),
      ).toBe(true);
      await expect(
        new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({
        authenticated: false,
        errorReason: 'token_revoked',
        credentialScope: 'system-shared',
      });
      expect(fs.existsSync(invalidatedAuth)).toBe(false);
      expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(1n);

      // 3. unproven 抑制标记严格保持非破坏：不得擅自删除未证明归属的链接。
      h.userDataDir = path.join(root, 'user-data-unproven');
      const unprovenHome = path.join(h.userDataDir, 'codex-home');
      const unprovenAuth = path.join(unprovenHome, 'auth.json');
      fs.mkdirSync(unprovenHome, { recursive: true });
      fs.linkSync(systemAuth, unprovenAuth);
      expect(
        writeUnprovenCodexAuthSuppressionMarker(
          unprovenHome,
          systemAuth,
          unprovenAuth,
          'token_revoked',
          'system-shared',
          'owner-a',
        ),
      ).toBe(true);
      await new DesktopCodexAuthAdapter().warmUp();
      await expect(
        new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' }),
      ).resolves.toMatchObject({ authenticated: false, errorReason: 'token_revoked' });
      expect(fs.existsSync(unprovenAuth)).toBe(true);
      fs.unlinkSync(unprovenAuth);
      expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(1n);

      // 4. 尚未对账迁移的存量硬链直接走显式 logout：拆掉硬链，保留系统凭证字节与 inode。
      h.userDataDir = path.join(root, 'user-data-logout');
      const logoutHome = path.join(h.userDataDir, 'codex-home');
      const logoutAuth = path.join(logoutHome, 'auth.json');
      fs.mkdirSync(logoutHome, { recursive: true });
      fs.linkSync(systemAuth, logoutAuth);
      expect(fs.statSync(systemAuth, { bigint: true }).nlink).toBe(2n);
      await new DesktopCodexAuthAdapter().logout();
      expect(fs.existsSync(logoutAuth)).toBe(false);
      expect(fs.statSync(systemAuth, { bigint: true })).toMatchObject({
        ino: systemBefore.ino,
        mtimeNs: systemBefore.mtimeNs,
        nlink: 1n,
      });
      expect(fs.readFileSync(systemAuth, 'utf8')).toBe(systemBytes);
    },
  );
});
