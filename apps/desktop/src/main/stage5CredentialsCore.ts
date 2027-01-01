import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isRendererSafeStorageOperationAllowed, providerSecretStorageKey } from '../shared/providerSecrets.js';

export interface CredentialLease {
  prepareIntent?(): Promise<() => Promise<void>>;
  assertDelivery?(): void;
  assertCurrent(): void;
  signal: AbortSignal;
  caller: 'window' | 'management';
  document: object;
  ownerScope?: { dataOwnerId: string | null; ownerGeneration: number };
}

export function checkCredentialLease(lease: CredentialLease) {
  if (!lease.document || (lease.caller !== 'window' && lease.caller !== 'management')) throw new Error('Invalid caller');
  lease.signal.throwIfAborted();
  lease.assertCurrent();
}

export interface CredentialFilePorts {
  root: string;
  storageKey(key: string): string | null;
  encrypt(value: string): Buffer;
  withWriter<T>(file: string, callback: () => T): Promise<T>;
  prepare(key: string, assertCurrent: () => void): Promise<{ ok: boolean }>;
  finalize(key: string, assertCurrent: () => void): Promise<{ ok: boolean }>;
  cancel(key: string): void;
  readPreviousXd(): string | null;
  notifyXd(value: string | null, previous: string | null): void;
}

function inode(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new Error('Credential target changed');
  return stat;
}

function identity(file: string) {
  const stat = inode(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Invalid credential file');
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':');
}

function directoryIdentity(stat: fs.BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function directoryId(dir: string) {
  const stat = inode(dir);
  if (!stat?.isDirectory() || fs.realpathSync(dir) !== dir) throw new Error('Invalid credential directory');
  return directoryIdentity(stat);
}

function matchesPinnedDirectory(fd: number, directory: string | null) {
  const stat = fs.fstatSync(fd, { bigint: true });
  return stat.isDirectory() && stat.ino !== 0n && stat.nlink > 0n && directoryIdentity(stat) === directory;
}

function replace(file: string, bytes: Buffer | null) {
  if (bytes === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
}

export function createCredentialFiles(ports: CredentialFilePorts) {
  const writers = new Map<string, { users: number; version?: symbol }>();
  const directoryInitializations = new Map<string, { users: number; fd?: number }>();
  async function change(lease: CredentialLease, key: string, value: string | null) {
    const check = () => checkCredentialLease(lease);
    check();
    const operation = value === null ? 'remove' : 'store';
    if (lease.caller === 'management' && (operation !== 'remove' || key !== providerSecretStorageKey('xd')) ||
      !/^[a-zA-Z0-9_-]+$/.test(key) || !isRendererSafeStorageOperationAllowed(key, operation)) {
      return { success: false, error: 'invalid key' };
    }
    const scoped = ports.storageKey(key);
    if (!scoped) return { success: !lease.prepareIntent && value === null };
    if (path.basename(scoped) !== scoped || /[/\\\0]/.test(scoped)) return { success: false, error: 'invalid key' };
    const root = fs.realpathSync(ports.root);
    const parent = directoryId(root);
    const dir = path.join(root, 'safe-storage');
    const file = path.join(dir, scoped + '.enc');
    function verifyRoot(delivery: boolean) {
      if (delivery && lease.assertDelivery) {
        lease.signal.throwIfAborted();
        lease.assertDelivery();
      } else check();
      if (directoryId(root) !== parent || fs.realpathSync(ports.root) !== root) throw new Error('Credential profile changed');
    }
    const assertRoot = () => verifyRoot(false);
    const bytes = value === null ? null : Buffer.from(ports.encrypt(value).toString('base64'));
    const token = Symbol();
    const state = writers.get(file) ?? { users: 0, version: undefined };
    const originalVersion = state.version;
    const currentDirectory = () => inode(dir) ? directoryId(dir) : null;
    const originalDirectory = currentDirectory();
    const originalFile = identity(file);
    const initialization = originalDirectory === null ? directoryInitializations.get(dir) ?? { users: 0 } : undefined;
    if (initialization) {
      initialization.users++;
      directoryInitializations.set(dir, initialization);
    }
    function directoryMatches(expected: string | null) {
      return currentDirectory() === expected &&
        (initialization?.fd === undefined || matchesPinnedDirectory(initialization.fd, expected));
    }
    let began = false;
    state.users++;
    writers.set(file, state);
    try {
      const consume = lease.prepareIntent && await lease.prepareIntent();
      began = true;
      if (!(await ports.prepare(key, assertRoot)).ok) return { success: false, error: 'codex_restart_failed' };
      const write = await ports.withWriter(file, async () => {
        if (consume) await consume();
        assertRoot();
        let directory = currentDirectory();
        const sameDirectory = initialization?.fd === undefined ? directory === originalDirectory :
          matchesPinnedDirectory(initialization.fd, directory);
        if (state.version !== originalVersion || !sameDirectory ||
          identity(file) !== originalFile) throw new Error('Credential target changed');
        if (initialization && directory === null && bytes !== null) {
          fs.mkdirSync(dir, { mode: 0o700 });
          initialization.fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          directory = directoryId(dir);
        }
        const before = identity(file);
        let previous: Buffer | null = null;
        if (before !== null) {
          const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          try { previous = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
        }
        const previousXd = value !== null && key === 'api_key' ? ports.readPreviousXd() : null;
        assertRoot();
        if (!directoryMatches(directory) || before !== identity(file))
          throw new Error('Credential target changed');
        replace(file, bytes);
        state.version = token;
        return { previous, previousXd, directory, current: identity(file) };
      });
      const assertPublication = () => {
        assertRoot();
        if (state.version !== token || identity(file) !== write.current ||
          !directoryMatches(write.directory)) throw new Error('Credential publication changed');
      };
      assertPublication();
      const finalized = await ports.finalize(key, assertPublication).catch(() => ({ ok: false }));
      return await ports.withWriter(file, () => {
        verifyRoot(finalized.ok);
        if (state.version !== token || !directoryMatches(write.directory) ||
          identity(file) !== write.current) return { success: false, error: 'superseded' };
        if (!finalized.ok) {
          replace(file, write.previous);
          return { success: false, error: 'codex_restart_failed' };
        }
        if (key === 'api_key') {
          if (lease.assertDelivery) {
            try { check(); } catch {
              verifyRoot(true);
              return { success: true };
            }
          }
          ports.notifyXd(value, write.previousXd);
        }
        return { success: true };
      });
    } catch {
      if (began) ports.cancel(key);
      return { success: false, error: operation + '_failed' };
    } finally {
      if (--state.users === 0) writers.delete(file);
      if (initialization && --initialization.users === 0) {
        directoryInitializations.delete(dir);
        if (initialization.fd !== undefined) fs.closeSync(initialization.fd);
      }
    }
  }
  return {
    async store(lease: CredentialLease, key: string, value: string) {
      try { return typeof value === 'string' && (await change(lease, key, value)).success; }
      catch { return false; }
    },
    async remove(lease: CredentialLease, key: string) {
      try { return await change(lease, key, null); }
      catch { return { success: false, error: 'remove_failed' }; }
    },
  };
}

export interface NativeLoginContext {
  beforeCommit?(): Promise<void>;
  signal: AbortSignal;
  assertCurrent(): void;
}
export function assertNativeLogin(context: NativeLoginContext) {
  context.signal.throwIfAborted();
  context.assertCurrent();
}

export type NativeProvider = 'claude' | 'xai';
type LoginResult = { ok: boolean; reason?: string };
export interface NativeOAuthPorts {
  login(provider: NativeProvider, context: NativeLoginContext, document: object, method?: 'browser' | 'device'): Promise<LoginResult>;
  effect(provider: NativeProvider, action: NativeAuthEffect, context: NativeLoginContext): void | Promise<void>;
  authorized(provider: NativeProvider): boolean;
}

export type NativeAuthEffect = 'resetCooldown' | 'bind' | 'attachPool' | 'probe' | 'broadcast' | 'syncUsage' |
  'detachPool' | 'unbind' | 'clearModels' | 'retainPresentation' | 'clearUsage' | 'discardDisk' |
  'clearMedia' | 'clearRateLimit' | 'refreshModels';

const nativeAuthEffects = {
  claude: {
    login: ['resetCooldown', 'bind', 'attachPool', 'probe', 'broadcast', 'syncUsage'],
    logout: ['detachPool', 'unbind', 'resetCooldown', 'broadcast', 'syncUsage', 'clearModels'],
  },
  xai: {
    login: ['retainPresentation', 'resetCooldown', 'clearUsage', 'clearModels', 'discardDisk',
      'clearMedia', 'clearRateLimit', 'syncUsage', 'broadcast', 'refreshModels'],
    logout: ['unbind', 'retainPresentation', 'resetCooldown', 'clearUsage', 'clearModels',
      'clearMedia', 'clearRateLimit', 'syncUsage', 'broadcast'],
  },
} satisfies Record<NativeProvider, Record<'login' | 'logout', NativeAuthEffect[]>>;

export function createNativeOAuthCommands(ports: NativeOAuthPorts) {
  const active = new Map<NativeProvider, { document: object; key?: string; cancel(): void; done: Promise<unknown> }>();
  function run(provider: NativeProvider, lease: CredentialLease & Pick<NativeLoginContext, 'beforeCommit'>, key: string | undefined, logout: boolean, method?: 'browser' | 'device') {
    checkCredentialLease(lease);
    const previous = active.get(provider);
    previous?.cancel();
    const controller = new AbortController();
    const signal = AbortSignal.any([lease.signal, controller.signal]);
    const context = { signal, beforeCommit: lease.beforeCommit, assertCurrent() {
      signal.throwIfAborted();
      lease.assertCurrent();
    } };
    const done = (async () => {
      await previous?.done.catch(() => undefined);
      context.assertCurrent();
      const result = logout ? undefined : await ports.login(provider, context, lease.document, method);
      context.assertCurrent();
      if (result && !result.ok) return { ok: false, reason: result.reason ?? 'unknown', authorized: provider === 'xai' && ports.authorized(provider) };
      if (lease.beforeCommit && (provider === 'claude' || logout)) {
        await lease.beforeCommit();
        context.assertCurrent();
      }
      for (const effect of nativeAuthEffects[provider][logout ? 'logout' : 'login']) {
        context.assertCurrent();
        await ports.effect(provider, effect, context);
      }
      if (provider === 'claude' && lease.assertDelivery) {
        signal.throwIfAborted();
        lease.assertDelivery();
      } else context.assertCurrent();
      return logout ? { authorized: ports.authorized(provider) } : { ok: true, authorized: ports.authorized(provider) };
    })().finally(() => {
      if (active.get(provider)?.done === done) active.delete(provider);
    });
    active.set(provider, { document: lease.document, key, cancel: () => controller.abort(), done });
    return done;
  }
  return {
    status: (provider: NativeProvider, lease: CredentialLease) => {
      checkCredentialLease(lease);
      return { authorized: ports.authorized(provider) };
    },
    login: (provider: NativeProvider, lease: CredentialLease, key?: string, method?: 'browser' | 'device') =>
      run(provider, lease, key, false, method),
    logout: (provider: NativeProvider, lease: CredentialLease) => run(provider, lease, undefined, true),
    captureCancel(provider: NativeProvider, lease: CredentialLease, key?: string) {
      checkCredentialLease(lease);
      const captured = active.get(provider);
      return () => {
        checkCredentialLease(lease);
        if (captured && captured === active.get(provider) && captured.document === lease.document &&
          (key === undefined || key === captured.key)) captured.cancel();
        return { authorized: ports.authorized(provider) };
      };
    },
  };
}
