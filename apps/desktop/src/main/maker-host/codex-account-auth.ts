import { parseCodexAccountIdentity, type AccountIdentity } from './codex-auth-identity.js';
export { parseCodexAccountIdentity } from './codex-auth-identity.js';
import { openManagementAuthorization, attachManagementAuthorization } from '../host-settings/managementAuthorization.js';
import { cloudManagementExecution } from '../host-settings/managementCalls.js';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AgentDeps, AuthState } from '@cindy/maker-core';
import { getActiveAppSession } from '../appSessionState.js';
import { getActiveCatalog } from './active-catalog.js';
import { terminateCodexLoginProcess, codexLoginArgs, type CodexLoginMode } from './codex-auth-state.js';
import { prepareCodexGlobalSkillsLinks } from './codex-global-skills.js';
import { prepareCodexGlobalRulesCopy } from './codex-global-rules.js';
import { prepareCodexGlobalPluginsBridge } from './codex-global-plugins.js';
import { DESKTOP_CAPABILITY_ROUTING_POLICY } from './capability-routing.js';
import { legacyCodexAccountHome } from './codex-account-path.js';

function regularFileIdentity(stat: fs.BigIntStats, allowHardLinks = false): string | false {
  return stat.isFile() && (allowHardLinks || stat.nlink === 1n) ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}` : false;
}

type CredentialSnapshot = { identity: string; bytes: Buffer };

function snapshotCredentialFile(file: string): CredentialSnapshot | null | false {
  const identity = credentialFileIdentity(file);
  if (typeof identity !== 'string') return identity;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!matchesCredentialFile(file, fd, identity)) return false;
    const bytes = fs.readFileSync(fd);
    return matchesCredentialFile(file, fd, identity) ? { identity, bytes } : false;
  } finally {
    fs.closeSync(fd);
  }
}

function credentialFileIdentity(file: string, allowHardLinks = false): string | null | false {
  try {
    return regularFileIdentity(fs.lstatSync(file, { bigint: true }), allowHardLinks);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function matchesCredentialFile(file: string, fd: number, identity: string): boolean {
  return regularFileIdentity(fs.fstatSync(fd, { bigint: true })) === identity && credentialFileIdentity(file) === identity;
}

function writeCredentialBytes(file: string, bytes: Buffer, identity: string | null): boolean {
  if (identity === null) {
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    return true;
  }
  const fd = fs.openSync(file, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!matchesCredentialFile(file, fd, identity)) return false;
    fs.writeFileSync(fd, bytes);
    fs.ftruncateSync(fd, bytes.length);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

function physicalDirectoryIdentity(dir: string, trustedRoot: string): string | null {
  try {
    const resolved = path.resolve(dir);
    const root = path.resolve(trustedRoot);
    const relative = path.relative(root, resolved);
    if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      let current = root;
      for (const segment of relative.split(path.sep)) {
        current = path.join(current, segment);
        if (!fs.lstatSync(current, { bigint: true }).isDirectory()) return null;
      }
    } else if (fs.realpathSync.native(path.dirname(resolved)) !== path.dirname(resolved)) {
      return null;
    }
    const stat = fs.lstatSync(resolved, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return null;
  }
}

function closeQuietly(fd: number): boolean {
  try {
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function readOwnedRegularFile(dir: string, trustedRoot: string, dirIdentity: string | null, name: string): Buffer | null {
  if (dirIdentity === null) return null;
  const file = path.join(dir, name);
  let linkStat: fs.BigIntStats;
  try {
    linkStat = fs.lstatSync(file, { bigint: true });
  } catch {
    return null;
  }
  if (!linkStat.isFile()) return null;
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== linkStat.dev || opened.ino !== linkStat.ino) return null;
    if (physicalDirectoryIdentity(dir, trustedRoot) !== dirIdentity) return null;
    const bytes = fs.readFileSync(fd);
    return physicalDirectoryIdentity(dir, trustedRoot) === dirIdentity ? bytes : null;
  } catch {
    return null;
  } finally {
    closeQuietly(fd);
  }
}

function restoreOwnedFileIfAbsent(dir: string, trustedRoot: string, dirIdentity: string | null, name: string, bytes: Buffer): void {
  if (dirIdentity === null || physicalDirectoryIdentity(dir, trustedRoot) !== dirIdentity) return;
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const staged = path.join(dir, `.${name}.${randomUUID()}.tmp`);
  let opened: fs.BigIntStats | undefined;
  const ownsStagedFile = () => {
    if (!opened?.isFile() || physicalDirectoryIdentity(dir, trustedRoot) !== dirIdentity) return false;
    const current = fs.lstatSync(staged, { bigint: true });
    return current.isFile() && current.dev === opened.dev && current.ino === opened.ino;
  };
  try {
    const fd = fs.openSync(staged, O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW ?? 0), 0o600);
    let closed: boolean;
    try {
      opened = fs.fstatSync(fd, { bigint: true });
      if (!ownsStagedFile()) return;
      fs.writeFileSync(fd, bytes);
    } finally {
      closed = closeQuietly(fd);
    }
    if (closed && ownsStagedFile()) fs.linkSync(staged, path.join(dir, name));
  } catch {
  } finally {
    try {
      if (ownsStagedFile()) fs.unlinkSync(staged);
    } catch {
    }
  }
}

function removeOwnedEntry(dir: string, trustedRoot: string, dirIdentity: string | null, name: string): boolean {
  if (dirIdentity === null || physicalDirectoryIdentity(dir, trustedRoot) !== dirIdentity) return false;
  const file = path.join(dir, name);
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(file, { bigint: true });
  } catch {
    return false;
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) return false;
  fs.rmSync(file, { force: true });
  return true;
}

export function createCodexAccountAuth(ports: {
  getUserDataDir(): string;
  getCodexBinary(): string | null;
  broadcastCodexAccountAuthReady(providerId: string): void;
  broadcastCodexAccountAuthStarted(providerId: string): void;
  isProvider?(providerId: string): boolean;
  accountHome?(providerId: string): string | undefined;
  loginProxyEnv?(accountHome: string): Promise<Record<string, string>>;
}) {
const { broadcastCodexAccountAuthReady, broadcastCodexAccountAuthStarted } = ports;
function isCodexAccountProvider(providerId?: string | null): boolean {
  return (
    !!providerId &&
    (ports.isProvider ? ports.isProvider(providerId) : getActiveCatalog().providers.some(
      (provider) =>
        provider.id === providerId &&
        provider.source === 'user' &&
        provider.auth.native === 'codex',
    ))
  );
}

function isOpenAiSubscriptionPoolProvider(providerId?: string | null): boolean {
  return (
    !!providerId &&
    getActiveCatalog().providers.some(
      (provider) =>
        provider.id === providerId &&
        provider.auth?.method === 'oauth' &&
        provider.subscriptionPool === 'openai',
    )
  );
}

function isOpenAiSubscriptionProviderId(providerId?: string | null): boolean {
  return (
    providerId === 'openai' ||
    isCodexAccountProvider(providerId) ||
    isOpenAiSubscriptionPoolProvider(providerId)
  );
}

async function invalidateCodexAccount(providerId: string, reason: string, failedAccessToken: string): Promise<void> {
  if (!isCodexAccountProvider(providerId)) throw new Error('OpenAI account is unavailable');
  const home = codexAccountHome(providerId);
  const current = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
  if (current.tokens?.access_token !== failedAccessToken) return;
  fs.writeFileSync(path.join(home, 'invalidated'), reason, { mode: 0o600 });
  await retireAccount(providerId);
}

function codexAccountOwnerDir(): string | null {
  const ownerId = getActiveAppSession().dataOwnerId;
  return ownerId ? createHash('sha256').update(ownerId).digest('hex') : null;
}

function codexAccountHome(providerId: string): string {
  if (!/^[a-z0-9_-]{1,40}$/.test(providerId)) throw new Error('Invalid Codex provider id');
  const owner = codexAccountOwnerDir();
  if (!owner) throw new Error('An active owner is required');
  const home = ports.accountHome?.(providerId) ?? legacyCodexAccountHome(ports.getUserDataDir(), getActiveAppSession().dataOwnerId, providerId);
  if (!path.isAbsolute(home)) throw new Error('Codex account home must be absolute');
  return home;
}

function codexAccountLoginName(
  name: string,
  previousIdentity: string | undefined,
  identity: string,
  occupiedNames: ReadonlySet<string>,
): string | undefined {
  if (previousIdentity === identity) return undefined;
  const oldBase = previousIdentity ? `OpenAI · ${previousIdentity}`.slice(0, 50) : undefined;
  const generated = oldBase && (
    name === oldBase ||
    (name.startsWith(oldBase) && /^ \((?:[2-9]|[1-9]\d+)\)$/.test(name.slice(oldBase.length)))
  );
  if (name !== 'OpenAI' && !generated) return undefined;
  const base = `OpenAI · ${identity}`.slice(0, 50);
  let next = base;
  for (let suffix = 2; occupiedNames.has(next); suffix++) next = `${base} (${suffix})`;
  return next;
}

function codexAccountState(providerId: string): AuthState {
  if (!isCodexAccountProvider(providerId))
    return { authenticated: false, errorReason: 'provider_unavailable' };
  try {
    const home = codexAccountHome(providerId);
    if (fs.existsSync(path.join(home, 'disconnected'))) return { authenticated: false };
    if (fs.existsSync(path.join(home, 'invalidated'))) return { authenticated: false, errorReason: 'oauth_expired' };
    const identity = parseCodexAccountIdentity(
      fs.readFileSync(path.join(home, 'auth.json'), 'utf8'),
    );
    const saved = JSON.parse(
      fs.readFileSync(path.join(home, 'account.json'), 'utf8'),
    ) as AccountIdentity;
    if (!identity || identity.principal !== saved.principal)
      return { authenticated: false, errorReason: 'account_mismatch' };
    return { authenticated: true, identity: identity.label, authSource: 'oauth' };
  } catch {
    return { authenticated: false };
  }
}

async function prepareCodexAccountHome(
  providerId: string,
  managedRoots: readonly string[],
  managedSkills: Awaited<ReturnType<NonNullable<AgentDeps['getManagedSkills']>>>,
  appDataDir?: string,
): Promise<string> {
  if (!codexAccountState(providerId).authenticated) throw new Error('Codex account requires login');
  const home = codexAccountHome(providerId);
  await Promise.all([
    prepareCodexGlobalSkillsLinks(home, { managedRoots, appDataDir, managedSkills }),
    prepareCodexGlobalRulesCopy(home),
  ]);
  const plugins = await prepareCodexGlobalPluginsBridge(home, {
    capabilityRouting: DESKTOP_CAPABILITY_ROUTING_POLICY,
  });
  if (plugins.routingFailures.length) throw new Error('Codex capability routing unavailable');
  return home;
}

const logins = new Map<string, { cancel: () => void; done: Promise<void> }>();
const disconnecting = new Set<string>();
let retireAccount: (providerId: string) => Promise<void> = async () => {};
function setCodexAccountRetirement(handler: (providerId: string) => Promise<void>): void {
  retireAccount = handler;
}
function cancelCodexAccountLogin(providerId: string): void {
  logins.get(codexAccountHome(providerId))?.cancel();
}

function isCodexAccountLoginActive(providerId: string): boolean {
  return logins.has(codexAccountHome(providerId));
}

async function loginCodexAccount(
  providerId: string,
  isCurrent: () => boolean,
  onBrowserUrl?: (url: string | null) => void,
  options?: { mode?: CodexLoginMode; onProgress?(text: string): void; beforeCommit?(): Promise<void>; signal?: AbortSignal },
): Promise<{
  ok: boolean;
  reason?: string;
  firstLogin?: boolean;
  previousIdentity?: string;
  identityChanged?: boolean;
  rollbackCredentials?: () => boolean;
}> {
  if (!isCodexAccountProvider(providerId)) throw new Error('Unknown Codex account provider');
  const owner = getActiveAppSession();
  const home = codexAccountHome(providerId);
  if (logins.has(home) || disconnecting.has(home))
    return { ok: false, reason: 'login_in_progress' };
  const binary = { binaryPath: ports.getCodexBinary() };
  if (!binary.binaryPath)
    return { ok: false, reason: 'codex_binary_missing' };
  let cancelled = options?.signal?.aborted === true;
  let proc: ChildProcess | undefined;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const operation = {
    done,
    cancel: () => {
      cancelled = true;
      if (proc) terminateCodexLoginProcess(proc);
    },
  };
  logins.set(home, operation);
  attachManagementAuthorization(operation.cancel);
  options?.signal?.addEventListener('abort', operation.cancel, { once: true });
  const current = () =>
    !cancelled && isCurrent() && getActiveAppSession().generation === owner.generation;
  const staging = path.join(home, `login-${randomUUID()}`);
  let accountAuthTransitionStarted = false;
  let accountAuthReadySent = false;
  try {
    await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
    await fsp.writeFile(
      path.join(staging, 'config.toml'),
      'cli_auth_credentials_store = "file"\n',
      { mode: 0o600 },
    );
    const proxyEnv = await ports.loginProxyEnv?.(home);
    if (!current()) return { ok: false, reason: 'login_cancelled' };
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      proc = spawn(binary.binaryPath!, codexLoginArgs(options?.mode), {
        env: {
          ...process.env,
          ...proxyEnv,
          CODEX_HOME: staging,
          ...(process.platform === 'linux' && cloudManagementExecution()
            ? { BROWSER: '/bin/true' }
            : {}),
        },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      let published = false;
      let outputActive = true;
      for (const [streamName, stream] of [['stdout', proc.stdout], ['stderr', proc.stderr]] as const) {
        let pending = '';
        let oversized = false;
        stream?.setEncoding('utf8');
        stream?.on('data', (chunk: string) => {
          if (outputActive && current()) options?.onProgress?.(`${streamName}:${chunk}`);
          for (const part of chunk.split(/(?<=\n)/)) {
            if (pending.length + part.length > 16_384) oversized = true;
            if (!oversized) pending += part;
            if (!part.endsWith('\n')) continue;
            if (!oversized && !published && outputActive && current()) {
              const candidate = pending.match(/https:\/\/auth\.openai\.com\/[^\s\x1b]+/)?.[0];
              if (candidate) {
                const url = new URL(candidate);
                if (url.origin === 'https://auth.openai.com' &&
                    ['/authorize', '/oauth/authorize'].includes(url.pathname) &&
                    !url.username && !url.password && !url.hash) {
                  published = true;
                  onBrowserUrl?.(url.href);
                  if (cloudManagementExecution()) void openManagementAuthorization(url.href, async () => {}).catch(operation.cancel);
                }
              }
            }
            pending = '';
            oversized = false;
          }
        });
      }
      const timeout = setTimeout(operation.cancel, 5 * 60_000);
      proc.once('error', (error) => {
        outputActive = false;
        clearTimeout(timeout);
        reject(error);
      });
      proc.once('exit', (code) => {
        outputActive = false;
        clearTimeout(timeout);
        resolve(code);
      });
    });
    if (!current()) return { ok: false, reason: 'login_cancelled' };
    if (exitCode !== 0) return { ok: false, reason: 'login_failed' };
    const raw = await fsp.readFile(path.join(staging, 'auth.json'), 'utf8');
    const identity = parseCodexAccountIdentity(raw);
    if (!identity) return { ok: false, reason: 'invalid_account' };
    if (options?.beforeCommit) await options.beforeCommit();
    if (!current()) return { ok: false, reason: 'login_cancelled' };
    broadcastCodexAccountAuthStarted(providerId);
    accountAuthTransitionStarted = true;
    await retireAccount(providerId);
    if (!current()) return { ok: false, reason: 'login_cancelled' };
    const files = ['auth.json', 'account.json', 'config.toml', 'disconnected', 'invalidated'];
    const before = new Map<string, CredentialSnapshot | null>();
    for (const file of files) {
      const snapshot = snapshotCredentialFile(path.join(home, file));
      if (snapshot === false) return { ok: false, reason: 'invalid_account' };
      before.set(file, snapshot);
    }
    let previous: AccountIdentity | null = null;
    const previousAccount = before.get('account.json');
    if (previousAccount) {
      try {
        previous = JSON.parse(previousAccount.bytes.toString('utf8'));
      } catch {
      }
    }
    const identityChanged = previous?.principal !== identity.principal;
    const trustedRoot = ports.getUserDataDir();
    const homeIdentity = physicalDirectoryIdentity(home, trustedRoot);
    const previousModelCache = identityChanged ? readOwnedRegularFile(home, trustedRoot, homeIdentity, 'models_cache.json') : null;
    let cacheRemoved = false;
    const published = new Map<string, string | null>();
    const publish = (file: string, source?: string) => {
      const target = path.join(home, file);
      const expected = before.get(file)?.identity ?? null;
      const written = source === undefined ? null : credentialFileIdentity(source);
      if (written === false || (source !== undefined && written === null) || credentialFileIdentity(target) !== expected) {
        throw new Error('Codex credential file changed before publication');
      }
      if (source !== undefined) fs.renameSync(source, target);
      else if (expected !== null) fs.rmSync(target);
      published.set(file, written);
    };
    const ownsPublication = () => [...published].every(([file, identity]) => credentialFileIdentity(path.join(home, file)) === identity);
    const restorePublication = (phase: 'interrupted' | 'completed') => {
      if (!published.size && !cacheRemoved) return true;
      const identityFiles = ['auth.json', 'account.json'];
      const interrupted = phase === 'interrupted';
      try {
        for (const file of identityFiles) {
          const target = path.join(home, file);
          const expected = published.get(file) ?? before.get(file)?.identity ?? null;
          if (credentialFileIdentity(target, interrupted) === expected) continue;
          if (!interrupted || published.has(file)) return false;
          const previous = before.get(file);
          const snapshot = snapshotCredentialFile(target);
          if (!previous || !snapshot || !snapshot.bytes.equals(previous.bytes)) return false;
        }
      } catch {
        return false;
      }
      let restored = true;
      for (const [file, identity] of [...published].reverse()) {
        const previous = before.get(file);
        if (!previous && identity === null) continue;
        const target = path.join(home, file);
        const replaceEntry = interrupted && identityFiles.includes(file);
        try {
          if (credentialFileIdentity(target, replaceEntry) !== identity) restored = false;
          else if (!previous) fs.rmSync(target);
          else if (replaceEntry) {
            const staged = path.join(staging, 'restore-' + file);
            fs.writeFileSync(staged, previous.bytes, { flag: 'wx', mode: 0o600 });
            if (credentialFileIdentity(target, true) === identity) fs.renameSync(staged, target);
            else restored = false;
          } else if (!writeCredentialBytes(target, previous.bytes, identity)) restored = false;
        } catch {
          restored = false;
        }
      }
      if (cacheRemoved && previousModelCache !== null) restoreOwnedFileIfAbsent(home, trustedRoot, homeIdentity, 'models_cache.json', previousModelCache);
      return restored;
    };
    const rollbackCredentials = () => {
      try {
        if (!ownsPublication() || !restorePublication('completed')) return false;
        if (getActiveAppSession().generation === owner.generation) {
          broadcastCodexAccountAuthStarted(providerId);
          broadcastCodexAccountAuthReady(providerId);
        }
        return true;
      } catch {
        return false;
      }
    };
    const stagedAccount = path.join(staging, 'publish-account.json');
    const stagedConfig = path.join(staging, 'publish-config.toml');
    fs.writeFileSync(stagedAccount, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(stagedConfig, 'cli_auth_credentials_store = "file"\n', { flag: 'wx', mode: 0o600 });
    try {
      if (identityChanged) cacheRemoved = removeOwnedEntry(home, trustedRoot, homeIdentity, 'models_cache.json');
      publish('account.json', stagedAccount);
      publish('config.toml', stagedConfig);
      publish('auth.json', path.join(staging, 'auth.json'));
      publish('disconnected');
      publish('invalidated');
      if (!ownsPublication()) throw new Error('Codex credential publication no longer owns the files');
    } catch (error) {
      if (!restorePublication('interrupted')) throw new Error('Codex credential publication failed and could not be fully restored', { cause: error });
      throw error;
    }
    broadcastCodexAccountAuthReady(providerId);
    accountAuthReadySent = true;
    return { ok: true, firstLogin: previous === null, previousIdentity: previous?.label, identityChanged, rollbackCredentials };
  } finally {
    onBrowserUrl?.(null);
    options?.signal?.removeEventListener('abort', operation.cancel);
    if (logins.get(home) === operation) logins.delete(home);
    try {
      await fsp.rm(staging, { recursive: true, force: true });
    } finally {
      if (accountAuthTransitionStarted && !accountAuthReadySent) {
        broadcastCodexAccountAuthReady(providerId);
      }
      finish();
    }
  }
}

async function logoutCodexAccount(providerId: string, guard?: () => void): Promise<void> {
  guard?.();
  const owner = getActiveAppSession();
  const home = codexAccountHome(providerId);
  if (disconnecting.has(home)) throw new Error('Codex account disconnect is already in progress');
  disconnecting.add(home);
  try {
    const login = logins.get(home);
    login?.cancel();
    await login?.done;
    if (guard) {
      guard();
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      guard();
      fs.writeFileSync(path.join(home, 'disconnected'), '', { mode: 0o600 });
      fs.rmSync(path.join(home, 'auth.json'), { force: true });
    } else {
      await fsp.mkdir(home, { recursive: true, mode: 0o700 });
      await fsp.writeFile(path.join(home, 'disconnected'), '', { mode: 0o600 });
      await fsp.rm(path.join(home, 'auth.json'), { force: true });
    }
    if (getActiveAppSession().generation === owner.generation) await retireAccount(providerId);
  } finally {
    disconnecting.delete(home);
  }
}

async function retireCodexAccount(providerId: string): Promise<void> {
  const owner = getActiveAppSession();
  const login = logins.get(codexAccountHome(providerId));
  login?.cancel();
  await login?.done;
  if (getActiveAppSession().generation !== owner.generation)
    throw new Error('Account changed during Codex retirement');
  await retireAccount(providerId);
}

function removeCodexAccountCredentialsReversibly(providerId: string): () => boolean {
  const home = codexAccountHome(providerId);
  const authPath = path.join(home, 'auth.json');
  let previous: Buffer | undefined;
  try {
    previous = fs.readFileSync(authPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  fs.rmSync(authPath, { force: true });
  return () => {
    try {
      if (fs.existsSync(authPath)) return false;
      if (previous) fs.writeFileSync(authPath, previous, { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  };
}

async function close(): Promise<void> {
  const active = [...logins.values()];
  for (const login of active) login.cancel();
  await Promise.allSettled(active.map(login => login.done));
}
return { isCodexAccountProvider, isOpenAiSubscriptionProviderId, invalidateCodexAccount, codexAccountOwnerDir, codexAccountHome, codexAccountLoginName, codexAccountState, prepareCodexAccountHome, setCodexAccountRetirement, cancelCodexAccountLogin, isCodexAccountLoginActive, loginCodexAccount, logoutCodexAccount, retireCodexAccount, removeCodexAccountCredentialsReversibly, close };
}
