import { canLinkFile } from './codexAuthTestFs.js';
import { configureOwnerContext } from '../../ownerContext.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@cindy/maker-core';
import { DesktopCodexAuthAdapter } from '../auth-adapters.js';
import { readInvalidatedSystemCodexAuthMarker } from '../codex-auth-invalidation.js';
import { currentCodexCredentialGeneration } from '../codexCredentialRead.js';
import {
  bindNativeProviderAuth,
  isNativeProviderAuthBound,
  isNativeProviderAuthRevoked,
  isNativeProviderAuthSelfAuthorized,
  isNativeProviderAuthSharedSystemCredential,
} from '../nativeProviderAuthBinding.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({ userDataDir: '', dataOwnerId: null as string | null, generation: 1 }));

vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => h.userDataDir, userDataPath: (...parts: string[]) => path.join(h.userDataDir, ...parts) }));
configureOwnerContext({
  read: () => ({ dataOwnerId: h.dataOwnerId, generation: h.generation, boundaryPending: false }),
  fallbackBaseDir: () => h.userDataDir,
});
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, getAppPath: () => h.userDataDir, isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../managed-skills.js', () => ({ listCindyManagedSkills: async () => [], cindyManagedSkillRoots: async () => [] }));
vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({
  disableShareAvailability: () => { throw new Error('Unexpected standby-share mutation in credential test'); },
}));
vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    getActiveAppSession: () => ({ mode: h.dataOwnerId ? ('cloud' as const) : ('signed-out' as const), dataOwnerId: h.dataOwnerId, generation: h.generation }),
    activeOwnerScopeKey: () => `${h.dataOwnerId ? 'cloud' : 'signed-out'}:${h.dataOwnerId ?? 'none'}:${h.generation}`,
    isAppSessionBoundaryPending: () => false,
  };
});

type HostAuth = {
  getState(opts?: Record<string, unknown>): Promise<AuthState>; getAuthEnv(opts?: Record<string, unknown>): Promise<Record<string, string>>;
  systemLogin: { reconcile(): Promise<void> };
};
type HostInvalidation = {
  invalidateHostCodexLogin(input: Record<string, unknown>): Promise<string>;
};
let createHostAuth: (codexHome: string, systemAuthPath: string, loginActive?: () => boolean) => HostAuth;
let createHostAccounts: (profileDir: string) => { isCodexAccountLoginActive(providerId: string): boolean };
let createHostAuthWithAccounts: (codexHome: string, systemAuthPath: string, accounts: unknown) => HostAuth & { logout(): Promise<void> };
let hostInvalidation: HostInvalidation;

beforeAll(async () => {
  const hostRuntime = '../../../../../host/src/agent/runtime.ts';
  const hostInvalidationModule = '../../../../../host/src/agent/codex-invalidation.ts';
  const runtime = (await import(/* @vite-ignore */ hostRuntime)) as {
    createCodexLocalCliAuth(gateway: null, route: undefined, codexHome: string, accounts?: unknown, config?: undefined, native?: unknown): Omit<HostAuth, 'systemLogin'>;
  };
  hostInvalidation = (await import(/* @vite-ignore */ hostInvalidationModule)) as HostInvalidation;
  const systemLoginModule = '../../../../../host/src/agent/codex-system-login.ts';
  const { createHostCodexSystemLogin } = (await import(/* @vite-ignore */ systemLoginModule)) as {
    createHostCodexSystemLogin(options: { codexHome: string; systemAuthPath: string | null; loginActive(): boolean }): HostAuth['systemLogin'];
  };
  const providerConfigModule = '../../../../../host/src/agent/provider-config.ts';
  const { createHostCodexAccounts } = (await import(/* @vite-ignore */ providerConfigModule)) as {
    createHostCodexAccounts(options: { profileDir: string }, scope: { owner: string; check(): void; closed(): boolean }): { isCodexAccountLoginActive(providerId: string): boolean };
  };
  createHostAccounts = profileDir => createHostCodexAccounts({ profileDir }, { owner: '', check: () => {}, closed: () => false });
  createHostAuthWithAccounts = (codexHome, systemAuthPath, accounts) => {
    const typed = accounts as { isCodexAccountLoginActive(providerId: string): boolean };
    const systemLogin = createHostCodexSystemLogin({ codexHome, systemAuthPath, loginActive: () => typed.isCodexAccountLoginActive('openai') });
    return Object.assign(runtime.createCodexLocalCliAuth(null, undefined, codexHome, accounts, undefined, { systemLogin }), { systemLogin }) as
      HostAuth & { logout(): Promise<void> };
  };
  createHostAuth = (codexHome, systemAuthPath, loginActive = () => false) => {
    const systemLogin = createHostCodexSystemLogin({ codexHome, systemAuthPath, loginActive });
    return Object.assign(runtime.createCodexLocalCliAuth(null, undefined, codexHome,
      { isCodexAccountLoginActive: () => loginActive() }, undefined, { systemLogin }), { systemLogin });
  };
}, 120_000);

const roots: string[] = [];
let scenario = 0;
let scenarioOwner = 'owner-0';
type Local = 'missing' | 'hardlink' | 'symlink' | 'file-same-account' | 'file-other-account' | 'directory';
type Binding = 'none' | 'shared' | 'isolated' | 'legacy-explicit';
interface Spec { system?: 'present' | 'missing' | 'no-account'; local: Local; binding: Binding; readOnlyHome?: boolean }

const authJson = (token: string, account: string) => JSON.stringify({ account: { email: 'fixture@example.test' }, tokens: { access_token: token, account_id: account } });

function fixture(spec: Spec) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-codex-system-login-')));
  roots.push(root);
  const home = path.join(root, 'home');
  const systemAuth = path.join(home, '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth), { recursive: true });
  if (spec.system === 'no-account') fs.writeFileSync(systemAuth, JSON.stringify({ tokens: { access_token: 'system-token-1' } }), { mode: 0o600 });
  else if (spec.system !== 'missing') fs.writeFileSync(systemAuth, authJson('system-token-1', 'workspace-a'), { mode: 0o600 });
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  h.userDataDir = path.join(root, 'user-data');
  h.dataOwnerId = scenarioOwner;
  h.generation = 1;
  const codexHome = path.join(h.userDataDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const authPath = path.join(codexHome, 'auth.json');
  if (spec.local === 'hardlink') fs.linkSync(systemAuth, authPath);
  if (spec.local === 'symlink') fs.symlinkSync(systemAuth, authPath);
  if (spec.local === 'file-same-account') fs.writeFileSync(authPath, authJson('local-token-1', 'workspace-a'), { mode: 0o600 });
  if (spec.local === 'file-other-account') fs.writeFileSync(authPath, authJson('local-token-1', 'workspace-b'), { mode: 0o600 });
  if (spec.local === 'directory') fs.mkdirSync(path.join(authPath, 'occupied'), { recursive: true });
  if (spec.binding === 'shared') bindNativeProviderAuth('openai', { sharedSystem: true });
  if (spec.binding === 'isolated') bindNativeProviderAuth('openai', { instanceIsolated: true });
  if (spec.binding === 'legacy-explicit') bindNativeProviderAuth('openai');
  if (spec.readOnlyHome) fs.chmodSync(codexHome, 0o500);
  const systemStat = spec.system !== 'missing' ? fs.statSync(systemAuth) : null;
  const systemBytes = spec.system !== 'missing' ? fs.readFileSync(systemAuth, 'utf8') : null;
  return {
    root, home, systemAuth, codexHome, authPath,
    enter() { vi.spyOn(os, 'homedir').mockReturnValue(home); h.userDataDir = path.join(root, 'user-data'); },
    systemUntouched() {
      if (!systemStat) return !fs.existsSync(systemAuth);
      const now = fs.statSync(systemAuth);
      return fs.readFileSync(systemAuth, 'utf8') === systemBytes && now.ino === systemStat.ino && now.mtimeMs === systemStat.mtimeMs;
    },
    systemRelogin(token = 'system-token-2') {
      const next = `${systemAuth}.next`;
      fs.writeFileSync(next, authJson(token, 'workspace-a'), { mode: 0o600 });
      fs.renameSync(next, systemAuth);
    },
  };
}

const linkKind = (file: string, systemAuth: string) => {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return fs.readlinkSync(file) === systemAuth ? 'symlink-to-system' : 'symlink-elsewhere';
    if (st.isDirectory()) return 'directory';
    return st.nlink > 1 ? 'hardlink' : 'file';
  } catch { return 'missing'; }
};

function outcome(f: ReturnType<typeof fixture>, state: AuthState) {
  f.enter();
  const marker = readInvalidatedSystemCodexAuthMarker(f.codexHome);
  return {
    state: {
      authenticated: state.authenticated, authSource: state.authSource, errorReason: state.errorReason,
      credentialScope: state.credentialScope, recoveryRequiredReason: state.recoveryRequiredReason,
    },
    link: linkKind(f.authPath, f.systemAuth),
    binding: {
      bound: isNativeProviderAuthBound('openai'), revoked: isNativeProviderAuthRevoked('openai'),
      sharedSystem: isNativeProviderAuthSharedSystemCredential('openai'), selfAuthorized: isNativeProviderAuthSelfAuthorized('openai'),
    },
    marker: marker && { reason: marker.reason, credentialScope: marker.credentialScope, recoveryOwner: marker.recoveryOwnerId ?? null, unproven: marker.unprovenCredentialAttribution === true },
    systemUntouched: f.systemUntouched(),
  };
}

const desktopRead = async (f: ReturnType<typeof fixture>) => { f.enter(); return outcome(f, await new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' })); };
const hostRead = async (f: ReturnType<typeof fixture>) => { f.enter(); return outcome(f, await createHostAuth(f.codexHome, f.systemAuth).getState({ credentialMode: 'oauth-bearer' })); };
const desktopReadDefault = async (f: ReturnType<typeof fixture>) => { f.enter(); return outcome(f, await new DesktopCodexAuthAdapter().getState()); };
const hostReadDefault = async (f: ReturnType<typeof fixture>) => { f.enter(); return outcome(f, await createHostAuth(f.codexHome, f.systemAuth).getState()); };

async function both(spec: Spec, steps: Array<{
  name: string;
  desktop?: (f: ReturnType<typeof fixture>) => Promise<unknown>;
  host?: (f: ReturnType<typeof fixture>) => Promise<unknown>;
  shared?: (f: ReturnType<typeof fixture>) => void;
}> = []) {
  const d = fixture(spec);
  const hst = fixture(spec);
  const results: Array<{ name: string; desktop: unknown; host: unknown }> = [];
  const localId = (f: ReturnType<typeof fixture>) => { try { return String(fs.lstatSync(f.authPath).ino); } catch { return 'missing'; } };
  const seen = new Map<unknown, string>([[d, localId(d)], [hst, localId(hst)]]);
  const replaced = (f: ReturnType<typeof fixture>) => { const now = localId(f); const before = seen.get(f); seen.set(f, now); return before !== now; };
  const record = async (name: string) => {
    const desktop = { ...await desktopRead(d), localReplaced: replaced(d) };
    const host = { ...await hostRead(hst), localReplaced: replaced(hst) };
    results.push({ name, desktop, host });
    expect(host, name).toEqual(desktop);
    expect(desktop.systemUntouched || name.includes('relogin'), `${name}: desktop left the system login unchanged`).toBe(true);
    return desktop;
  };
  await record('open');
  for (const step of steps) {
    d.enter(); step.shared?.(d); await step.desktop?.(d);
    hst.enter(); step.shared?.(hst); await step.host?.(hst);
    await record(step.name);
  }
  for (const f of [d, hst]) if (spec.readOnlyHome) fs.chmodSync(f.codexHome, 0o700);
  return results;
}

beforeEach(() => { scenarioOwner = `owner-${++scenario}`; });

afterEach(() => {
  vi.restoreAllMocks();
  h.dataOwnerId = null;
  for (const root of roots.splice(0)) {
    try { fs.chmodSync(path.join(root, 'user-data', 'codex-home'), 0o700); } catch { }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const invalidateBoth = (kind: 'attributed' | 'unattributed') => ({
  name: `${kind} invalidation`,
  desktop: async (f: ReturnType<typeof fixture>) => new DesktopCodexAuthAdapter().invalidate('token_revoked', kind === 'attributed'
    ? { credentialGeneration: JSON.stringify(currentCodexCredentialGeneration(f.authPath)) } : { credentialAttribution: 'unproven' }),
  host: async (f: ReturnType<typeof fixture>) => hostInvalidation.invalidateHostCodexLogin({ codexHome: f.codexHome, systemAuthPath: f.systemAuth,
    reason: 'token_revoked', ...(kind === 'attributed'
      ? { credentialGeneration: JSON.stringify(currentCodexCredentialGeneration(f.authPath)) } : { credentialAttribution: 'unproven', loginInProgress: () => false }) }),
});
const relogin = { name: 'system relogin', shared: (f: ReturnType<typeof fixture>) => f.systemRelogin() };

describe('the Host reconciles with the system Codex login as the installed desktop does', () => {
  for (const link of ['hardlink', 'symlink'] as const) {
    for (const kind of ['attributed', 'unattributed'] as const) {
      it.skipIf(!canLinkFile)(`an inherited ${link}ed login, ${kind} invalidation, then a system re-login`, async () => {
        const results = await both({ local: link, binding: 'shared' }, [invalidateBoth(kind), { name: 'restart' }, relogin, { name: 'after relogin, again' }]);
        expect(results.at(-1)!.desktop).toMatchObject({ link: 'symlink-to-system' });
      });
    }
  }

  it('a fresh profile claims a shared login only when file symlinks are available', async () => {
    const [open] = await both({ local: 'missing', binding: 'none' });
    expect(open!.desktop).toMatchObject(canLinkFile
      ? { state: { authenticated: true, credentialScope: 'system-shared' }, link: 'symlink-to-system', binding: { bound: true } }
      : { state: { authenticated: false }, link: 'missing', binding: { bound: false }, systemUntouched: true });
  });

  it('no system login: nothing is linked', async () => {
    const [open] = await both({ system: 'missing', local: 'missing', binding: 'none' });
    expect(open!.desktop).toMatchObject({ state: { authenticated: false }, link: 'missing' });
  });

  it('a signed-in system login that cannot be linked reports the same reason on the default entry', async () => {
    const spec = { local: 'missing', binding: 'none' } as const;
    const d = fixture(spec);
    const hst = fixture(spec);
    const symlink = vi.spyOn(fs.promises, 'symlink').mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'EPERM' }),
    );
    try {
      const desktop = await desktopReadDefault(d);
      const host = await hostReadDefault(hst);
      expect(symlink).toHaveBeenCalled();
      expect(host).toEqual(desktop);
      expect(desktop.state).toMatchObject({ authenticated: false, errorReason: 'codex_shared_auth_link_unavailable' });
      expect(desktop.link).toBe('missing');
      expect(desktop.binding).toMatchObject({ bound: false });
      expect(desktop.systemUntouched).toBe(true);
      expect(host.systemUntouched).toBe(true);
    } finally {
      symlink.mockRestore();
    }
  });

  describe.each(['desktop', 'host'] as const)('%s automatic Windows auth linking', (side) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    afterEach(() => { Object.defineProperty(process, 'platform', platform); });

    function deniedLink(code = 'EPERM', syscall = 'symlink') {
      const f = fixture({ local: 'missing', binding: 'none' });
      f.enter();
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      const symlink = vi.spyOn(fs.promises, 'symlink').mockRejectedValue(
        Object.assign(new Error('denied'), { code, syscall }),
      );
      let adapter = side === 'desktop' ? new DesktopCodexAuthAdapter() : createHostAuth(f.codexHome, f.systemAuth);
      const nextSession = () => {
        h.generation++;
        if (side === 'host') adapter = createHostAuth(f.codexHome, f.systemAuth);
      };
      return {
        f,
        symlink,
        read: (opts?: Record<string, unknown>) => adapter.getState(opts),
        nextSession,
      };
    }

    it('backs off repeated symlink denial without losing independent login or extending the retry window', async () => {
      const { f, symlink, read } = deniedLink();
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      for (const elapsed of [0, 1_000, 9 * 60_000]) {
        clock.mockReturnValue(start + elapsed);
        expect(await read()).toMatchObject({ authenticated: false, errorReason: 'codex_shared_auth_link_unavailable' });
      }
      expect(symlink).toHaveBeenCalledTimes(1);
      expect(f.systemUntouched()).toBe(true);
      expect(fs.existsSync(f.authPath)).toBe(false);
      expect(isNativeProviderAuthBound('openai')).toBe(false);
      clock.mockReturnValue(start + 10 * 60_000);
      await read();
      expect(symlink).toHaveBeenCalledTimes(2);
    });

    it('retries after system login changes, session changes or a local login appears and goes away', async () => {
      const { f, symlink, read, nextSession } = deniedLink();
      await read();
      const changed = new Date(fs.statSync(f.systemAuth).mtimeMs + 5_000);
      f.systemRelogin();
      fs.utimesSync(f.systemAuth, changed, changed);
      await read();
      expect(symlink).toHaveBeenCalledTimes(2);
      nextSession();
      await read();
      expect(symlink).toHaveBeenCalledTimes(3);
      fs.writeFileSync(f.authPath, authJson('independent', 'workspace-b'), { mode: 0o600 });
      await read();
      expect(symlink).toHaveBeenCalledTimes(3);
      expect(fs.readFileSync(f.authPath, 'utf8')).toBe(authJson('independent', 'workspace-b'));
      fs.unlinkSync(f.authPath);
      await read();
      expect(symlink).toHaveBeenCalledTimes(4);
    });

    it.each([['EBUSY', 'symlink'], ['EPERM', 'stat']])('does not delay %s from %s', async (code, syscall) => {
      const { symlink, read } = deniedLink(code, syscall);
      await read();
      await read();
      expect(symlink).toHaveBeenCalledTimes(2);
    });

    it('bypasses backoff once on explicit retrySharedLink, keeps background reads backed off, and recovers once symlink succeeds', async () => {
      const { f, symlink, read } = deniedLink();
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);

      expect(await read()).toMatchObject({ authenticated: false, errorReason: 'codex_shared_auth_link_unavailable' });
      expect(symlink).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(start + 60_000);
      expect(await read()).toMatchObject({ authenticated: false, errorReason: 'codex_shared_auth_link_unavailable' });
      expect(symlink).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(start + 120_000);
      expect(await read({ retrySharedLink: true })).toMatchObject({ authenticated: false, errorReason: 'codex_shared_auth_link_unavailable' });
      expect(symlink).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(start + 11 * 60_000);
      expect(await read()).toMatchObject({ authenticated: false, errorReason: 'codex_shared_auth_link_unavailable' });
      expect(symlink).toHaveBeenCalledTimes(2);

      if (canLinkFile) {
        symlink.mockRestore();
        clock.mockReturnValue(start + 11 * 60_000 + 5_000);
        const recovered = await read({ retrySharedLink: true });
        expect(recovered).toMatchObject({
          authenticated: true,
          authSource: 'oauth',
          credentialScope: 'system-shared',
        });
        expect(fs.lstatSync(f.authPath).isSymbolicLink()).toBe(true);
        expect(isNativeProviderAuthBound('openai')).toBe(true);
      } else {
        symlink.mockImplementationOnce(async (_target, sidecarPath) => {
          fs.linkSync(f.systemAuth, String(sidecarPath));
        });
        clock.mockReturnValue(start + 11 * 60_000 + 5_000);
        const recovered = await read({ retrySharedLink: true });
        expect(recovered).toMatchObject({
          authenticated: true,
          authSource: 'oauth',
          credentialScope: 'system-shared',
        });
        expect(isNativeProviderAuthBound('openai')).toBe(true);
      }
      expect(f.systemUntouched()).toBe(true);
    });

    it('awaits an inflight background reconcile before running a manual retrySharedLink attempt', async () => {
      const { f, symlink, read } = deniedLink();
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);

      await read();
      expect(symlink).toHaveBeenCalledTimes(1);

      let releaseStat!: () => void;
      const statGate = new Promise<void>((resolve) => { releaseStat = resolve; });
      const origStat = fs.promises.stat.bind(fs.promises);
      let gated = false;
      vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, opts) => {
        if (!gated && String(target) === f.systemAuth) {
          gated = true;
          await statGate;
        }
        return origStat(target as never, opts as never);
      });

      clock.mockReturnValue(start + 60_000);
      const backgroundRead = read();
      await Promise.resolve();
      const manualRetry = read({ retrySharedLink: true });
      releaseStat();
      await Promise.all([backgroundRead, manualRetry]);

      expect(symlink).toHaveBeenCalledTimes(2);
      expect(f.systemUntouched()).toBe(true);
    });

    it('keeps an existing standalone independent login untouched even when retrySharedLink is set', async () => {
      const { f, symlink, read } = deniedLink();
      await read();
      expect(symlink).toHaveBeenCalledTimes(1);
      fs.writeFileSync(f.authPath, authJson('independent', 'workspace-b'), { mode: 0o600 });
      bindNativeProviderAuth('openai', { instanceIsolated: true });

      const state = await read({ retrySharedLink: true });
      expect(symlink).toHaveBeenCalledTimes(1);
      expect(state).toMatchObject({
        authenticated: true,
        authSource: 'oauth',
        credentialScope: 'instance-isolated',
      });
      expect(fs.readFileSync(f.authPath, 'utf8')).toBe(authJson('independent', 'workspace-b'));
      expect(f.systemUntouched()).toBe(true);
    });
  });

  it('a healthy hardlink is migrated without copying the system login', async () => {
    const [open] = await both({ local: 'hardlink', binding: 'shared' });
    expect(open!.desktop).toMatchObject(canLinkFile
      ? { link: 'symlink-to-system' }
      : { link: 'missing', state: { authenticated: false }, systemUntouched: true });
  });

  it('a login made in Cindy stays the instance\'s own', async () => {
    const [open] = await both({ local: 'file-other-account', binding: 'isolated' });
    expect(open!.desktop).toMatchObject({ link: 'file', state: { authenticated: true, credentialScope: 'instance-isolated' } });
  });

  it('an account-distinct legacy explicit login is kept and promoted', async () => {
    const [open] = await both({ local: 'file-other-account', binding: 'legacy-explicit' });
    expect(open!.desktop).toMatchObject({ link: 'file' });
  });

  it('an unproven local file of the same account is relinked, except on Windows where it is kept', async () => {
    const [open] = await both({ local: 'file-same-account', binding: 'none' });
    expect(open!.desktop).toMatchObject({ link: process.platform === 'win32' ? 'file' : 'symlink-to-system' });
  });

  it.skipIf(!canLinkFile)('an explicit disconnect suppresses the system login until it is replaced', async () => {
    await both({ local: 'symlink', binding: 'shared' }, [
      { name: 'disconnect', desktop: async () => new DesktopCodexAuthAdapter().logout(),
        host: async f => hostLogout(f) },
      { name: 'restart after disconnect' },
      relogin,
      { name: 'after relogin following a disconnect' },
    ]);
  });

  it('an explicit disconnect before migration detaches a legacy hardlink on both sides', async () => {
    const d = fixture({ local: 'hardlink', binding: 'shared' });
    const hst = fixture({ local: 'hardlink', binding: 'shared' });
    d.enter(); await new DesktopCodexAuthAdapter().logout();
    hst.enter(); await hostLogout(hst);
    const desktop = await desktopRead(d);
    const host = await hostRead(hst);
    expect(host).toEqual(desktop);
    expect(desktop).toMatchObject({
      state: { authenticated: false, errorReason: 'user_disconnected' },
      link: 'missing',
      systemUntouched: true,
    });
    expect(fs.statSync(d.systemAuth, { bigint: true }).nlink).toBe(1n);
    expect(fs.statSync(hst.systemAuth, { bigint: true }).nlink).toBe(1n);
  });

  it('a login in progress is not reconciled', async () => {
    const d = fixture({ local: 'missing', binding: 'none' });
    const adapter = new DesktopCodexAuthAdapter() as unknown as { pendingLogin: unknown; getState(o: unknown): Promise<AuthState> };
    adapter.pendingLogin = {};
    const desktop = outcome(d, await adapter.getState({ credentialMode: 'oauth-bearer' }));
    const hst = fixture({ local: 'missing', binding: 'none' });
    const host = outcome(hst, await createHostAuth(hst.codexHome, hst.systemAuth, () => true).getState({ credentialMode: 'oauth-bearer' }));
    expect(host).toEqual(desktop);
    expect(desktop.link).toBe('missing');
  });

  it.skipIf(!canLinkFile)('within one process, after an invalidation and after the system re-login', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const f = fixture({ local: 'symlink', binding: 'shared' });
      const adapter = side === 'desktop' ? new DesktopCodexAuthAdapter() : null;
      const auth = side === 'host' ? createHostAuth(f.codexHome, f.systemAuth) : null;
      const read = async () => outcome(f, side === 'desktop'
        ? await adapter!.getState({ credentialMode: 'oauth-bearer' })
        : await auth!.getState({ credentialMode: 'oauth-bearer' }));
      const before = await read();
      if (side === 'desktop') await adapter!.invalidate('token_revoked', { credentialGeneration: JSON.stringify(currentCodexCredentialGeneration(f.authPath)) });
      else await hostInvalidation.invalidateHostCodexLogin({ codexHome: f.codexHome, systemAuthPath: f.systemAuth, reason: 'token_revoked',
        credentialGeneration: JSON.stringify(currentCodexCredentialGeneration(f.authPath)) });
      const invalidated = await read();
      f.systemRelogin();
      const recovered = await read();
      results.push({ before, invalidated, recovered: { ...recovered, systemUntouched: undefined } });
    }
    expect(results[1]).toEqual(results[0]);
  });

  it('a spawn environment read reconciles only where getAuthEnv does', async () => {
    vi.spyOn(DesktopCodexAuthAdapter.prototype, 'ensureGlobalCodexAssets').mockResolvedValue(undefined);
    for (const mode of ['oauth-bearer', 'gateway-key', 'provider-oauth'] as const) {
      const results: unknown[] = [];
      for (const side of ['desktop', 'host'] as const) {
        const f = fixture({ local: 'missing', binding: 'none' });
        if (side === 'desktop') await new DesktopCodexAuthAdapter().getAuthEnv({ credentialMode: mode });
        else await createHostAuth(f.codexHome, f.systemAuth).getAuthEnv({ credentialMode: mode });
        results.push({ link: linkKind(f.authPath, f.systemAuth), bound: isNativeProviderAuthBound('openai'), systemUntouched: f.systemUntouched() });
      }
      expect(results[1], mode).toEqual(results[0]);
      expect(results[0], mode).toMatchObject({ link: mode === 'oauth-bearer' && canLinkFile ? 'symlink-to-system' : 'missing', systemUntouched: true });
    }
  });

  it('an owner change during reconciliation never binds the outgoing owner', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const f = fixture({ local: 'missing', binding: 'none' });
      const outgoing = h.dataOwnerId!;
      const read = side === 'desktop'
        ? new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' })
        : createHostAuth(f.codexHome, f.systemAuth).getState({ credentialMode: 'oauth-bearer' });
      h.dataOwnerId = `${outgoing}-incoming`; h.generation = 2;
      await read.catch(() => undefined);
      const incomingBound = isNativeProviderAuthBound('openai');
      h.dataOwnerId = outgoing; h.generation = 1;
      results.push({ link: linkKind(f.authPath, f.systemAuth), outgoingBound: isNativeProviderAuthBound('openai'), incomingBound, systemUntouched: f.systemUntouched() });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).toMatchObject({ outgoingBound: false, systemUntouched: true });
  });

  for (const kind of ['attributed', 'unattributed'] as const) {
    it.skipIf(!canLinkFile)(`a startup pass after an ${kind} invalidation keeps the login suppressed`, async () => {
      const results: unknown[] = [];
      for (const side of ['desktop', 'host'] as const) {
        const f = fixture({ local: 'symlink', binding: 'shared' });
        const generation = JSON.stringify(currentCodexCredentialGeneration(f.authPath));
        if (side === 'desktop') {
          await new DesktopCodexAuthAdapter().invalidate('token_revoked', kind === 'attributed' ? { credentialGeneration: generation } : { credentialAttribution: 'unproven' });
          await new DesktopCodexAuthAdapter().warmUp();
        } else {
          await hostInvalidation.invalidateHostCodexLogin({ codexHome: f.codexHome, systemAuthPath: f.systemAuth, reason: 'token_revoked',
            ...(kind === 'attributed' ? { credentialGeneration: generation } : { credentialAttribution: 'unproven', loginInProgress: () => false }) });
          await createHostAuth(f.codexHome, f.systemAuth).systemLogin.reconcile();
        }
        results.push({ link: linkKind(f.authPath, f.systemAuth), bound: isNativeProviderAuthBound('openai'), systemUntouched: f.systemUntouched() });
      }
      expect(results[1]).toEqual(results[0]);
    });
  }

  it('a startup pass during which the owner changes binds nobody', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const f = fixture({ local: 'missing', binding: 'none' });
      const outgoing = h.dataOwnerId!;
      const pass = side === 'desktop' ? new DesktopCodexAuthAdapter().warmUp() : createHostAuth(f.codexHome, f.systemAuth).systemLogin.reconcile();
      h.dataOwnerId = `${outgoing}-incoming`; h.generation = 2;
      await pass;
      const incomingBound = isNativeProviderAuthBound('openai');
      h.dataOwnerId = outgoing; h.generation = 1;
      results.push({ link: linkKind(f.authPath, f.systemAuth), outgoingBound: isNativeProviderAuthBound('openai'), incomingBound });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).toMatchObject({ outgoingBound: false, incomingBound: false });
  });

  it('a login that starts during a pass stops it before the link and the claim', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const f = fixture({ local: 'missing', binding: 'none' });
      let loginActive = false;
      if (side === 'desktop') {
        const adapter = new DesktopCodexAuthAdapter() as unknown as { pendingLogin: unknown; warmUp(): Promise<void> };
        const pass = adapter.warmUp();
        adapter.pendingLogin = {};
        await pass;
      } else {
        const pass = createHostAuth(f.codexHome, f.systemAuth, () => loginActive).systemLogin.reconcile();
        loginActive = true;
        await pass;
      }
      results.push({ link: linkKind(f.authPath, f.systemAuth), bound: isNativeProviderAuthBound('openai') });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).toEqual({ link: 'missing', bound: false });
  });

  it('a system login without an account is not linked', async () => {
    const [open] = await both({ system: 'no-account', local: 'missing', binding: 'none' });
    expect(open!.desktop).toMatchObject({ link: 'missing' });
  });

  it('an unbound healthy hardlink is marked shared, relinked and claimed', async () => {
    await both({ local: 'hardlink', binding: 'none' });
  });

  it.skipIf(!canLinkFile)('a renewed system login is restored only to the owner it was invalidated for', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const f = fixture({ local: 'symlink', binding: 'shared' });
      const owner = h.dataOwnerId!;
      const generation = JSON.stringify(currentCodexCredentialGeneration(f.authPath));
      if (side === 'desktop') await new DesktopCodexAuthAdapter().invalidate('token_revoked', { credentialGeneration: generation });
      else await hostInvalidation.invalidateHostCodexLogin({ codexHome: f.codexHome, systemAuthPath: f.systemAuth, reason: 'token_revoked', credentialGeneration: generation });
      f.systemRelogin();
      h.dataOwnerId = `${owner}-other`;
      const other = side === 'desktop'
        ? outcome(f, await new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' }))
        : outcome(f, await createHostAuth(f.codexHome, f.systemAuth).getState({ credentialMode: 'oauth-bearer' }));
      h.dataOwnerId = owner;
      results.push({ other, ownerBoundAfter: isNativeProviderAuthBound('openai') });
    }
    expect(results[1]).toEqual(results[0]);
  });

  it.skipIf(!canLinkFile)('a healthy hardlink under a legacy explicit binding is marked shared before the relink', async () => {
    const [open] = await both({ local: 'hardlink', binding: 'legacy-explicit' });
    expect(open!.desktop).toMatchObject({ link: 'symlink-to-system', binding: { sharedSystem: true } });
  });

  it('invalidating a hardlink the system login has left behind keeps the shared scope', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const f = fixture({ local: 'hardlink', binding: 'shared' });
      f.systemRelogin();
      const generation = JSON.stringify(currentCodexCredentialGeneration(f.authPath));
      if (side === 'desktop') await new DesktopCodexAuthAdapter().invalidate('token_revoked', { credentialGeneration: generation });
      else await hostInvalidation.invalidateHostCodexLogin({ codexHome: f.codexHome, systemAuthPath: f.systemAuth, reason: 'token_revoked', credentialGeneration: generation });
      const marker = readInvalidatedSystemCodexAuthMarker(f.codexHome);
      results.push({ scope: marker?.credentialScope ?? null, recoveryOwner: Boolean(marker?.recoveryOwnerId), link: linkKind(f.authPath, f.systemAuth) });
    }
    expect(results[1]).toEqual(results[0]);
  });

  for (const source of ['the engine, without a credential generation', 'the subscription bridge, without a context'] as const) {
    it.skipIf(!canLinkFile)(`invalidating a shared system login reported by ${source}`, async () => {
      const engine = source.startsWith('the engine');
      const results: unknown[] = [];
      for (const side of ['desktop', 'host'] as const) {
        const f = fixture({ local: 'symlink', binding: 'shared' });
        if (side === 'desktop') await new DesktopCodexAuthAdapter().invalidate('token_revoked', engine ? { providerId: 'openai' } : undefined);
        else await hostInvalidation.invalidateHostCodexLogin({ codexHome: f.codexHome, systemAuthPath: f.systemAuth, reason: 'token_revoked',
          ...(engine ? { hostBound: true, providerId: 'openai', isCodexAccountProvider: () => false } : {}) });
        const marker = readInvalidatedSystemCodexAuthMarker(f.codexHome);
        const shape = marker && { scope: marker.credentialScope ?? null, recoveryOwner: Boolean(marker.recoveryOwnerId), keys: Object.keys(marker).sort(),
          system: [marker.dev, marker.ino].map(value => (value === 0 ? 0 : 'set')) };
        const read = async () => outcome(f, side === 'desktop'
          ? await new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' })
          : await createHostAuth(f.codexHome, f.systemAuth).getState({ credentialMode: 'oauth-bearer' }));
        const after = await read();
        f.systemRelogin();
        const relogged = await read();
        results.push({ shape, after, relogged: { ...relogged, systemUntouched: undefined } });
      }
      expect(results[1]).toEqual(results[0]);
      expect((results[0] as { shape: { scope: string } }).shape.scope).toBe(engine ? 'unknown' : 'system-shared');
    });
  }

  it.skipIf(!canLinkFile)('invalidating a shared system login rewritten in place since the spawn', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const f = fixture({ local: 'symlink', binding: 'shared' });
      const generation = JSON.stringify(currentCodexCredentialGeneration(f.authPath));
      const ino = fs.statSync(f.systemAuth).ino;
      fs.writeFileSync(f.systemAuth, authJson('system-token-1b', 'workspace-a'), { mode: 0o600 });
      expect(fs.statSync(f.systemAuth).ino).toBe(ino);
      const current = currentCodexCredentialGeneration(f.systemAuth)!;
      if (side === 'desktop') await new DesktopCodexAuthAdapter().invalidate('token_revoked', { credentialGeneration: generation });
      else await hostInvalidation.invalidateHostCodexLogin({ codexHome: f.codexHome, systemAuthPath: f.systemAuth, reason: 'token_revoked',
        credentialGeneration: generation, hostBound: true, loginInProgress: () => false });
      const marker = readInvalidatedSystemCodexAuthMarker(f.codexHome);
      const shape = marker && { scope: marker.credentialScope ?? null, recoveryOwner: Boolean(marker.recoveryOwnerId), keys: Object.keys(marker).sort(),
        suppresses: marker.localSha256 === current.sha256 ? 'current' : 'other' };
      const read = async () => outcome(f, side === 'desktop'
        ? await new DesktopCodexAuthAdapter().getState({ credentialMode: 'oauth-bearer' })
        : await createHostAuth(f.codexHome, f.systemAuth).getState({ credentialMode: 'oauth-bearer' }));
      const after = await read();
      f.systemRelogin();
      const relogged = await read();
      results.push({ shape, after: { ...after, systemUntouched: undefined }, relogged: { ...relogged, systemUntouched: undefined } });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).toMatchObject({ shape: { scope: 'unknown', recoveryOwner: false, suppresses: 'current' } });
  });

  it('invalidating when codex-home is a link to the system ~/.codex keeps the system login file', async () => {
    const results: unknown[] = [];
    for (const side of ['desktop', 'host'] as const) {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-codex-home-link-')));
      roots.push(root);
      const home = path.join(root, 'home');
      const systemDir = path.join(home, '.codex');
      const systemAuth = path.join(systemDir, 'auth.json');
      fs.mkdirSync(systemDir, { recursive: true });
      fs.writeFileSync(systemAuth, authJson('system-token-1', 'workspace-a'), { mode: 0o600 });
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      h.userDataDir = path.join(root, 'user-data');
      h.dataOwnerId = scenarioOwner;
      fs.mkdirSync(h.userDataDir, { recursive: true });
      const codexHome = path.join(h.userDataDir, 'codex-home');
      fs.symlinkSync(systemDir, codexHome, process.platform === 'win32' ? 'junction' : 'dir');
      bindNativeProviderAuth('openai', { sharedSystem: true });
      const before = { bytes: fs.readFileSync(systemAuth, 'utf8'), stat: fs.statSync(systemAuth) };
      const generation = JSON.stringify(currentCodexCredentialGeneration(systemAuth));
      if (side === 'desktop') await new DesktopCodexAuthAdapter().invalidate('token_revoked', { credentialGeneration: generation });
      else await hostInvalidation.invalidateHostCodexLogin({ codexHome, systemAuthPath: systemAuth, reason: 'token_revoked',
        credentialGeneration: generation, hostBound: true, isCodexAccountProvider: () => false });
      const after = fs.existsSync(systemAuth) ? fs.statSync(systemAuth) : null;
      const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
      results.push({
        kept: after !== null,
        bytes: after !== null && fs.readFileSync(systemAuth, 'utf8') === before.bytes,
        inode: after?.ino === before.stat.ino,
        mtime: after?.mtimeMs === before.stat.mtimeMs,
        marker: marker && { reason: marker.reason, scope: marker.credentialScope ?? null },
        bound: isNativeProviderAuthBound('openai'),
      });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).toMatchObject({ kept: true, bytes: true, inode: true, mtime: true });
  });

  it('relink failure: the link cannot be created (link-unsupported)', async () => {
    await both({ local: 'missing', binding: 'none', readOnlyHome: true });
  });

  it('relink failure: the swap fails and the entry stays (swap-failed-intact)', async () => {
    const [open] = await both({ local: 'directory', binding: 'none' });
    expect(open!.desktop).toMatchObject({ link: 'directory' });
  });
});

async function hostLogout(f: ReturnType<typeof fixture>) {
  f.enter();
  await createHostAuthWithAccounts(f.codexHome, f.systemAuth, createHostAccounts(h.userDataDir)).logout();
}
