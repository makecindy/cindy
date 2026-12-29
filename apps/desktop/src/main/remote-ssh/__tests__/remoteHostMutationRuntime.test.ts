import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import type {
  HostConfig,
  ManagedConfigWriteToken,
  ReadSshConfigResult,
} from '@cindy/maker-remote-ssh';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<unknown> | unknown>(),
  readSshConfigDetailed: vi.fn(),
  addManagedHostWithInclude: vi.fn(),
  rollbackAdd: vi.fn(),
  updateManagedHostFields: vi.fn(),
  removeManagedHost: vi.fn(),
  patchPref: vi.fn(),
  removePref: vi.fn(),
  clearAgentProxy: vi.fn(),
  removeMcpPref: vi.fn(),
  invalidateMcpEndpoint: vi.fn(),
  dbLimit: vi.fn(),
  getDbClient: vi.fn(),
  logWarn: vi.fn(),
  send: vi.fn(),
  userData: '',
  lockDepth: 0,
  lockWaitMs: 12_000,
  writesOutsideLock: [] as string[],
}));

vi.mock('../sshDirectoryWriterLockCore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sshDirectoryWriterLockCore.js')>();
  const path = await import('node:path');
  return {
    ...actual,
    withSshDirectoryWriterLock: <T>(work: () => Promise<T>) => actual.withSshDirectoryWriterLock(async () => {
      mocks.lockDepth++;
      try { return await work(); } finally { mocks.lockDepth--; }
    }, { lockPath: path.join(mocks.userData, 'home', '.cindy', '.locks', 'ssh-directory-writer.lock'), waitMs: mocks.lockWaitMs }),
  };
});

vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    createLogger: () => ({
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: mocks.logWarn,
      error: vi.fn(),
    }),
  };
});

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>();
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-remote-ssh-runtime-'));
  return {
    ...actual,
    app: Object.assign(Object.create(actual.app), {
      getPath: (name: string) => (name === 'userData' ? mocks.userData : actual.app.getPath(name as never)),
    }),
    ipcMain: {
      ...actual.ipcMain,
      handle: vi.fn((channel: string, handler: (...args: any[]) => unknown) => {
        mocks.handlers.set(channel, handler);
      }),
    },
    BrowserWindow: class {
      static getAllWindows() { return [{ isDestroyed: () => false, webContents: { send: mocks.send } }]; }
    },
  };
});

vi.mock('@cindy/maker-remote-ssh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/maker-remote-ssh')>();
  return {
    ...actual,
    defaultSshConfigPath: () => '/virtual/.ssh/config',
    defaultManagedSshConfigPath: () => '/virtual/.ssh/cindy.conf',
    readSshConfigDetailed: mocks.readSshConfigDetailed,
    addManagedHostWithInclude: mocks.addManagedHostWithInclude,
    updateManagedHostFields: mocks.updateManagedHostFields,
    removeManagedHost: mocks.removeManagedHost,
  };
});

vi.mock('../../appSessionState.js', async (original) => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  peekCommittedAppSession: () => ({ generation: 1, dataOwnerId: 'fixture-owner' }),
  isAppSessionBoundaryPending: () => false,
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: mocks.getDbClient,
}));

vi.mock('../ssh-host-prefs-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ssh-host-prefs-store.js')>();
  return {
    ...actual,
    getSshHostAgentProxy: () => null,
    getSshHostAutoConnect: () => false,
    getSshHostDisplayName: (hostId: string) => hostId,
    hasAnyAutoConnectHost: () => false,
    readSshHostPrefs: () => ({}),
    patchSshHostPref: mocks.patchPref,
    removeSshHostPref: mocks.removePref,
    setSshHostAutoConnect: vi.fn(),
  };
});

vi.mock('../agent-proxy.js', () => ({
  applyAgentProxyForHost: vi.fn(async () => undefined),
  clearAgentProxyTunnelState: mocks.clearAgentProxy,
  clearAgentProxyTunnelStateAndWait: vi.fn(async () => undefined),
  disposeAllTunnels: vi.fn(async () => undefined),
  getAgentProxyTunnelState: () => null,
  getRemoteAgentProxyEnvUppercase: () => ({}),
  handleAgentProxyMainHostDown: vi.fn(),
  initAgentProxy: vi.fn(),
  killRemoteCodexDaemon: vi.fn(async () => undefined),
  reconcileCodexAgentProxyEnv: vi.fn(async () => undefined),
  teardownAgentProxyOnUserDisconnect: vi.fn(async () => undefined),
}));

vi.mock('../cc-manager-install.js', () => ({
  clearCcManagerInstallCache: vi.fn(),
  runCcMgrUpgrade: vi.fn(),
  listPendingCcMgrUpgrades: vi.fn(() => []),
  dismissPendingCcMgrUpgrade: vi.fn(),
  ensureCcManagerInstalledOrInstall: vi.fn(),
}));

vi.mock('../codex-remote-mcp.js', () => ({
  invalidateRemoteCodexMcpEndpointState: mocks.invalidateMcpEndpoint,
  removeRemoteMcpForwardPref: mocks.removeMcpPref,
}));

vi.mock('../../maker-host/index.js', () => ({
  getMakerIfReady: () => null,
  softCloseCcSessionsForHost: vi.fn(async () => undefined),
}));

import {
  addRemoteSshHost,
  ensureRemoteHostReady,
  getRemoteSshHostKeyStore,
  getRemoteSshPool,
  isRemoteHostKeyKnown,
  onRemoteSshHostRemoved,
  setRemoteSshDeviceHostResolver,
  updateRemoteSshHost,
  upsertPinnedDeviceHost,
  renamePinnedDeviceHost,
  removeRemoteSshHost,
  REMOTE_SSH_PUSH,
  probeRemoteWorkingDirectory,
  registerRemoteSshIpc,
  registerRemoteSshInstallCommandIpc,
  REMOTE_SSH_INVOKE,
  type PinnedDeviceHostSpec,
} from '../index.js';
import { listSetupSshHosts } from '../setupMigrationSsh.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';

it('exports the current setup pin after another process rotates it', async () => {
  const config = host('setup-export', { hostname: 'setup.fixture' });
  const store = getRemoteSshHostKeyStore();
  const key = 'setup.fixture:22';
  await store.set(key, 'SHA256:first');
  expect(await store.get(key)).toBe('SHA256:first');
  await getRemoteSshPool().hydrate([config]);
  mocks.readSshConfigDetailed.mockResolvedValue(successfulRead([config]));
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    const [module, profile, key] = process.argv.slice(1);
    const adapter = await import(module);
    const { createProfileHostKeyStore } = adapter.default ?? adapter;
    await createProfileHostKeyStore(profile).replace(key, 'SHA256:first', 'SHA256:second', () => true);
  `, new URL('../profileHostKeyStore.ts', import.meta.url).href, mocks.userData, key], { timeout: 20_000 });
  expect(await store.get(key)).toBe('SHA256:first');
  expect(await listSetupSshHosts()).toEqual([expect.objectContaining({ id: config.id, hostKey: 'SHA256:second' })]);
}, 25_000);

function host(id: string, overrides: Partial<HostConfig> = {}): HostConfig {
  return {
    id,
    hostname: `192.0.2.${id.length}`,
    port: 22,
    user: 'developer',
    authMethod: 'agent',
    source: 'ssh-config',
    managedByCindy: true,
    ...overrides,
  };
}

function successfulRead(hosts: HostConfig[]): ReadSshConfigResult {
  return {
    hosts,
    diagnostic: null,
    warnings: [],
    managedConfigWriteToken: 'a'.repeat(64) as ManagedConfigWriteToken,
  };
}

function failedRead(): ReadSshConfigResult {
  return {
    hosts: [],
    diagnostic: {
      path: '/virtual/.ssh/config',
      kind: 'syntax',
      message: 'fixture parse failure',
      recoveryHint: 'fix fixture',
    },
    warnings: [],
  };
}

const fixtureFrame = {};
const fixtureEvent = { senderFrame: fixtureFrame, sender: Object.assign(new EventEmitter(), { mainFrame: fixtureFrame }) };

function handler(channel: string): (...args: any[]) => Promise<any> {
  const registered = mocks.handlers.get(channel);
  if (!registered) throw new Error(`handler not registered: ${channel}`);
  return async (event: object, ...args: any[]) => registered(Object.keys(event).length ? event : fixtureEvent, ...args);
}

let initialListResult: {
  hosts: unknown[];
  warningCount: number;
  diagnostic: { kind: string } | null;
};

beforeAll(async () => {
  mocks.readSshConfigDetailed.mockResolvedValue(failedRead());
  registerRemoteSshIpc();
  initialListResult = await handler(REMOTE_SSH_INVOKE.LIST)({});
  mocks.readSshConfigDetailed.mockResolvedValue(successfulRead([]));
  await handler(REMOTE_SSH_INVOKE.RELOAD_CONFIG)({});
});

afterAll(() => {
  if (mocks.userData) rmSync(mocks.userData, { recursive: true, force: true });
});

afterEach(() => {
  expect(mocks.writesOutsideLock).toEqual([]);
});

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.readSshConfigDetailed.mockReset();
  mocks.rollbackAdd.mockReset().mockResolvedValue(true);
  mocks.writesOutsideLock = [];
  mocks.lockWaitMs = 12_000;
  const insideLock = (name: string) => { if (mocks.lockDepth !== 1) mocks.writesOutsideLock.push(name); };
  mocks.addManagedHostWithInclude.mockImplementation(async () => { insideLock('add'); return { rollback: mocks.rollbackAdd }; });
  mocks.updateManagedHostFields.mockReset().mockImplementation(async () => { insideLock('update'); });
  mocks.removeManagedHost.mockReset().mockImplementation(async () => { insideLock('remove'); });
  mocks.invalidateMcpEndpoint.mockReset();
  mocks.dbLimit.mockReset().mockResolvedValue([]);
  mocks.getDbClient.mockReturnValue({
    drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.dbLimit }) }) }) },
  });
  mocks.logWarn.mockReset();
  await getRemoteSshPool().hydrate([]);
  mocks.readSshConfigDetailed.mockImplementation(async () => successfulRead(
    getRemoteSshPool().list().map((snapshot) => snapshot.config),
  ));
});

describe('remote SSH mutation runtime semantics', () => {
  describe.each(['UPDATE', 'REMOVE'] as const)('%s session references', (operation) => {
    it.each(['deleted', 'active', 'archived'])('checks the target’s %s session', async (status) => {
      const target = host('reference-target');
      const updated = { ...target, hostname: '192.0.2.99' };
      await getRemoteSshPool().hydrate([target]);
      let diskHosts = [target];
      mocks.readSshConfigDetailed.mockImplementation(async () => successfulRead(diskHosts));
      mocks.updateManagedHostFields.mockImplementationOnce(async () => { diskHosts = [updated]; });
      mocks.removeManagedHost.mockImplementationOnce(async () => { diskHosts = []; });
      const db = new Database(':memory:');
      try {
        db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, remote_host_id TEXT, status TEXT NOT NULL)');
        const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
        insert.run('earlier', target.id, 'deleted');
        insert.run('unrelated', 'another-host', 'active');
        insert.run('last', target.id, status);
        mocks.getDbClient.mockReturnValue({ drizzle: drizzle(db) });
        const result = operation === 'UPDATE'
          ? handler(REMOTE_SSH_INVOKE.UPDATE)({}, { ...updated, displayName: target.id })
          : handler(REMOTE_SSH_INVOKE.REMOVE)({}, { id: target.id });
        const write = operation === 'UPDATE' ? mocks.updateManagedHostFields : mocks.removeManagedHost;
        if (status === 'deleted') {
          await result;
          expect(write).toHaveBeenCalledOnce();
        } else {
          await expect(result).rejects.toMatchObject({
            code: 'PRECONDITION_FAILED', message: expect.stringContaining('仍被远端会话引用'),
          });
          expect(write).not.toHaveBeenCalled();
        }
      } finally {
        db.close();
      }
    });
  });

  it('renames through the Agent patch path without rewriting a key-backed connection', async () => {
    const original = host('agent-name', { managedByCindy: false, authMethod: 'key', identityFile: '/private/id_ed25519', port: 2222 });
    await getRemoteSshPool().hydrate([original]);
    mocks.dbLimit.mockResolvedValue([{ id: 'existing-session' }]);
    await updateRemoteSshHost({ id: original.id, displayName: '家里的服务器' }, { patch: true });
    expect(mocks.patchPref).toHaveBeenCalledWith(original.id, expect.objectContaining({ displayName: '家里的服务器' }));
    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
    expect(getRemoteSshPool().get(original.id)?.config).toEqual(original);
  });

  it('broadcasts the remaining SSH list after a native removal', async () => {
    const target = host('delete-from-agent');
    const other = host('keep-from-agent', { authMethod: 'key', identityFile: '/private/keep-key' });
    await getRemoteSshPool().hydrate([target, other]);
    mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([target, other]))
      .mockResolvedValueOnce(successfulRead([other]));
    await removeRemoteSshHost({ id: target.id });
    const receipt = mocks.send.mock.calls.find(([channel]) => channel === REMOTE_SSH_PUSH.HOSTS_CHANGED);
    expect(receipt?.[1].hosts.map((entry: { config: { id: string } }) => entry.config.id)).toEqual([other.id]);
    expect(JSON.stringify(receipt)).not.toContain('/private/keep-key');
  });

  it.each(['\n', '\r', '\r\n'])('rejects injected protocol lines before remote execution (%j)', async (separator) => {
    await getRemoteSshPool().hydrate([host('worker-dir')]);
    const remote = getRemoteSshPool().get('worker-dir')!;
    const status = vi.spyOn(remote, 'getStatus').mockReturnValue('ready');
    const exec = vi.spyOn(remote, 'exec');
    try {
      await expect(probeRemoteWorkingDirectory('worker-dir', `/missing${separator}dir /other`))
        .rejects.toThrow('unsupported control characters');
      expect(exec).not.toHaveBeenCalled();
    } finally {
      exec.mockRestore();
      status.mockRestore();
    }
  });

  // symlink-platform-skip: Windows cannot represent CR/LF in directory names used as link targets.
  it.skipIf(process.platform === 'win32')('validates physical paths before emitting the line protocol', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cindy-stat-framing-'));
    await getRemoteSshPool().hydrate([host('worker-dir')]);
    const remote = getRemoteSshPool().get('worker-dir')!;
    const status = vi.spyOn(remote, 'getStatus').mockReturnValue('ready');
    const exec = vi.spyOn(remote, 'exec').mockImplementation(async (command) => {
      try {
        return { exitCode: 0, signal: null, stdout: `banner\n${execSync(command, { encoding: 'utf8' })}`, stderr: '' };
      } catch {
        return { exitCode: 64, signal: null, stdout: '', stderr: 'unsupported physical path' };
      }
    });
    try {
      const normal = join(root, 'project ');
      mkdirSync(normal);
      await expect(probeRemoteWorkingDirectory('worker-dir', normal)).resolves.toBe(realpathSync(normal));
      for (const [i, suffix] of ['\n', '\r', '\ndir other'].entries()) {
        const target = join(root, `target${suffix}`);
        const alias = join(root, `alias-${i}`);
        mkdirSync(target);
        symlinkSync(target, alias);
        await expect(probeRemoteWorkingDirectory('worker-dir', alias)).rejects.toThrow('bash exit=64');
        await expect(probeRemoteWorkingDirectory('worker-dir', join(alias, 'missing'))).rejects.toThrow('bash exit=64');
      }
    } finally {
      exec.mockRestore();
      status.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['dir /remote/project \n', 'Welcome\nnotice\ndir /remote/project \n', 'Welcome\r\ndir /remote/project \r\n'])('preserves trailing whitespace after shell startup output: %j', async (stdout) => {
    await getRemoteSshPool().hydrate([host('worker-dir')]);
    const remote = getRemoteSshPool().get('worker-dir')!;
    const status = vi.spyOn(remote, 'getStatus').mockReturnValue('ready');
    const identity = vi.spyOn(remote, 'captureReadyHostKey').mockResolvedValue({ fingerprint: 'fixture', assertCurrent() {} });
    const exec = vi.spyOn(remote, 'exec').mockResolvedValue({
      exitCode: 0, signal: null, stdout, stderr: '',
    });
    try {
      await expect(probeRemoteWorkingDirectory('worker-dir', '/remote/project '))
        .resolves.toBe('/remote/project ');
      await expect(handler(REMOTE_SSH_INVOKE.STAT_REMOTE_PATH)({}, { id: 'worker-dir', path: '/remote/project ' }))
        .resolves.toEqual({ kind: 'dir', resolvedPath: '/remote/project ' });
      expect(exec).toHaveBeenCalledWith(expect.stringContaining("'/remote/project '"),
        expect.objectContaining({ timeoutMs: 10_000 }));
    } finally {
      exec.mockRestore();
      identity.mockRestore();
      status.mockRestore();
    }
  });

  it('returns the exact SSH directory name after creating a missing directory', async () => {
    const target = host('mkdir-host');
    await getRemoteSshPool().hydrate([target]);
    const remote = getRemoteSshPool().get(target.id)!;
    const status = vi.spyOn(remote, 'getStatus').mockReturnValue('ready');
    const identity = vi.spyOn(remote, 'captureReadyHostKey').mockResolvedValue({ fingerprint: 'fixture', assertCurrent() {} });
    const exec = vi.spyOn(remote, 'exec').mockResolvedValue({
      exitCode: 0, signal: null, stdout: 'Welcome\r\n/remote/project \r\n', stderr: '',
    });
    try {
      await expect(handler(REMOTE_SSH_INVOKE.MKDIR_P_REMOTE)({}, { id: target.id, path: '/remote/project ' }))
        .resolves.toEqual({ resolvedPath: '/remote/project ' });
    } finally {
      exec.mockRestore();
      identity.mockRestore();
      status.mockRestore();
    }
  });

  it.each([true, false])('reconnects only the selected Worker host before probing (success=%s)', async (succeeds) => {
    const pool = getRemoteSshPool();
    await pool.hydrate([host('worker-dir'), host('unrelated')]);
    const remote = pool.get('worker-dir')!;
    let ready = false;
    const status = vi.spyOn(remote, 'getStatus').mockImplementation(() => ready ? 'ready' : 'disconnected');
    const connect = vi.spyOn(pool, 'connect').mockImplementation(async () => {
      if (!succeeds) throw new Error('fixture connection failed');
      ready = true;
    });
    const exec = vi.spyOn(remote, 'exec').mockResolvedValue({
      exitCode: 0, signal: null, stdout: 'banner\ndir /remote/project \n', stderr: '',
    });
    try {
      const result = probeRemoteWorkingDirectory('worker-dir', '/remote/project ');
      if (succeeds) {
        await expect(result).resolves.toBe('/remote/project ');
        expect(connect.mock.invocationCallOrder[0]).toBeLessThan(exec.mock.invocationCallOrder[0]!);
      } else {
        await expect(result).rejects.toThrow('fixture connection failed');
        expect(exec).not.toHaveBeenCalled();
      }
      expect(connect).toHaveBeenCalledExactlyOnceWith('worker-dir');
    } finally {
      exec.mockRestore();
      connect.mockRestore();
      status.mockRestore();
    }
  });

  it('marks missing remote directories with ENOENT while keeping non-directory files untagged', async () => {
    await getRemoteSshPool().hydrate([host('worker-dir')]);
    const remote = getRemoteSshPool().get('worker-dir')!;
    const status = vi.spyOn(remote, 'getStatus').mockReturnValue('ready');
    const exec = vi.spyOn(remote, 'exec');
    try {
      exec.mockResolvedValueOnce({ exitCode: 0, signal: null, stdout: 'missing /remote/gone\n', stderr: '' });
      await expect(probeRemoteWorkingDirectory('worker-dir', '/remote/gone')).rejects.toMatchObject({
        message: 'Remote working directory is unavailable',
        code: 'ENOENT',
      });

      exec.mockResolvedValueOnce({ exitCode: 0, signal: null, stdout: 'file /remote/not-dir\n', stderr: '' });
      const fileError = await probeRemoteWorkingDirectory('worker-dir', '/remote/not-dir').catch((err) => err);
      expect(fileError).toBeInstanceOf(Error);
      expect(fileError.message).toBe('Remote working directory is unavailable');
      expect((fileError as NodeJS.ErrnoException).code).toBeUndefined();

      exec.mockResolvedValueOnce({ exitCode: 0, signal: null, stdout: 'symlink-missing /remote/dangling\n', stderr: '' });
      const linkError = await probeRemoteWorkingDirectory('worker-dir', '/remote/dangling').catch((err) => err);
      expect(linkError).toBeInstanceOf(Error);
      expect(linkError.message).toBe('Remote working directory is unavailable');
      expect((linkError as NodeJS.ErrnoException).code).toBeUndefined();

      exec.mockResolvedValueOnce({ exitCode: 0, signal: null, stdout: 'inaccessible /remote/private/nested/ref\n', stderr: '' });
      await expect(probeRemoteWorkingDirectory('worker-dir', '/remote/private/nested/ref')).rejects.toMatchObject({
        message: 'Remote working directory is inaccessible',
        code: 'EACCES',
      });
    } finally {
      exec.mockRestore();
      status.mockRestore();
    }
  });

  // symlink-platform-skip: Requires POSIX bash to execute the remote stat script locally.
  it.skipIf(process.platform === 'win32')('does not tag dangling SSH symlinks or symlinked missing ancestors with ENOENT', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-ssh-dangling-')));
    await getRemoteSshPool().hydrate([host('worker-dir')]);
    const remote = getRemoteSshPool().get('worker-dir')!;
    const status = vi.spyOn(remote, 'getStatus').mockReturnValue('ready');
    const identity = vi.spyOn(remote, 'captureReadyHostKey').mockResolvedValue({ fingerprint: 'fixture', assertCurrent() {} });
    const exec = vi.spyOn(remote, 'exec').mockImplementation(async (command) => ({
      exitCode: 0,
      signal: null,
      stdout: execSync(command, { encoding: 'utf8' }),
      stderr: '',
    }));
    try {
      const genuineMissing = join(root, 'genuine-missing');
      await expect(probeRemoteWorkingDirectory('worker-dir', genuineMissing)).rejects.toMatchObject({
        message: 'Remote working directory is unavailable',
        code: 'ENOENT',
      });

      const danglingLink = join(root, 'dangling-link');
      symlinkSync(join(root, 'no-such-target'), danglingLink);
      const danglingError = await probeRemoteWorkingDirectory('worker-dir', danglingLink).catch((err) => err);
      expect(danglingError).toBeInstanceOf(Error);
      expect(danglingError.message).toBe('Remote working directory is unavailable');
      expect((danglingError as NodeJS.ErrnoException).code).toBeUndefined();

      const trailingSlashError = await probeRemoteWorkingDirectory('worker-dir', `${danglingLink}/`).catch((err) => err);
      expect(trailingSlashError).toBeInstanceOf(Error);
      expect(trailingSlashError.message).toBe('Remote working directory is unavailable');
      expect((trailingSlashError as NodeJS.ErrnoException).code).toBeUndefined();

      const ancestorChildError = await probeRemoteWorkingDirectory('worker-dir', join(danglingLink, 'child')).catch((err) => err);
      expect(ancestorChildError).toBeInstanceOf(Error);
      expect(ancestorChildError.message).toBe('Remote working directory is unavailable');
      expect((ancestorChildError as NodeJS.ErrnoException).code).toBeUndefined();

      const existingTarget = join(root, 'existing-other');
      mkdirSync(existingTarget);
      const redirectedAncestor = join(root, 'redirected-ancestor');
      symlinkSync(existingTarget, redirectedAncestor);
      const redirectedChildError = await probeRemoteWorkingDirectory('worker-dir', join(redirectedAncestor, 'missing-child')).catch((err) => err);
      expect(redirectedChildError).toBeInstanceOf(Error);
      expect(redirectedChildError.message).toBe('Remote working directory is unavailable');
      expect((redirectedChildError as NodeJS.ErrnoException).code).toBeUndefined();

      await expect(handler(REMOTE_SSH_INVOKE.STAT_REMOTE_PATH)({}, { id: 'worker-dir', path: danglingLink }))
        .resolves.toMatchObject({ kind: 'missing' });

      if (process.getuid?.() !== 0) {
        const privateDir = join(root, 'private');
        const nestedRef = join(privateDir, 'nested', 'ref');
        mkdirSync(nestedRef, { recursive: true });
        chmodSync(privateDir, 0o000);
        try {
          await expect(probeRemoteWorkingDirectory('worker-dir', nestedRef)).rejects.toMatchObject({
            message: 'Remote working directory is inaccessible',
            code: 'EACCES',
          });
          await expect(probeRemoteWorkingDirectory('worker-dir', join(privateDir, 'nested'))).rejects.toMatchObject({
            message: 'Remote working directory is inaccessible',
            code: 'EACCES',
          });
          await expect(handler(REMOTE_SSH_INVOKE.STAT_REMOTE_PATH)({}, { id: 'worker-dir', path: nestedRef }))
            .rejects.toThrow('inaccessible');
        } finally {
          chmodSync(privateDir, 0o700);
        }
      }
    } finally {
      exec.mockRestore();
      identity.mockRestore();
      status.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns a cold-start diagnostic instead of making the host list look valid and empty', () => {
    expect(initialListResult).toMatchObject({
      hosts: [],
      warningCount: 0,
      diagnostic: { kind: 'syntax' },
    });
  });

  it('does not expose main-only SSH authentication metadata or warning paths over LIST IPC', async () => {
    const visible = host('visible', {
      identityFile: '/Users/example/.ssh/private.key',
      sshAuthentication: {
        identitiesOnly: true,
        identityAgent: '/private/tmp/agent.sock',
        configuredIdentityFiles: ['/Users/example/.ssh/private.key'],
        identityFileDirectiveSeen: true,
        identityFileNoneSeen: false,
        allowedAgentFingerprints: ['SHA256:secret-fingerprint'],
      },
    });
    mocks.readSshConfigDetailed.mockResolvedValueOnce({
      hosts: [visible],
      diagnostic: null,
      warnings: ['/Users/example/.ssh/config:12: unsupported conditional Include'],
    });

    const result = await handler(REMOTE_SSH_INVOKE.RELOAD_CONFIG)({});
    expect(result.warningCount).toBe(1);
    expect(result).not.toHaveProperty('warnings');
    expect(result).not.toHaveProperty('managedConfigWriteToken');
    expect(result.hosts[0].config).not.toHaveProperty('sshAuthentication');
    expect(result.hosts[0].config).not.toHaveProperty('identityFile');
    expect(result.hosts[0].config).toMatchObject({
      identityFileConfigured: true,
      identityFileName: 'private.key',
    });
    expect(JSON.stringify(result)).not.toContain('secret-fingerprint');
    expect(JSON.stringify(result)).not.toContain('/Users/example/.ssh/private.key');
    expect(JSON.stringify(result)).not.toContain('/Users/example/.ssh/config');
  });

  it('preserves an existing main-only identity path when Renderer edits other fields', async () => {
    const current = host('preserve-key', {
      authMethod: 'key',
      identityFile: '/Users/example/.ssh/preserve.key',
    });
    await getRemoteSshPool().hydrate([current]);
    const onDisk = { ...getRemoteSshPool().get(current.id)!.config };
    const updated = { ...onDisk, hostname: '192.0.2.210' };
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([onDisk]))
      .mockResolvedValueOnce(successfulRead([onDisk]))
      .mockResolvedValueOnce(successfulRead([updated]));

    const result = await handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      id: current.id,
      displayName: current.id,
      hostname: updated.hostname,
      port: current.port,
      user: current.user,
      authMethod: current.authMethod,
      identityFileUnchanged: true,
    });

    expect(mocks.updateManagedHostFields).toHaveBeenCalledWith(
      expect.objectContaining({ identityFile: current.identityFile }),
      expect.any(String),
      'a'.repeat(64), expect.any(Function),
    );
    expect(result.host.config).toMatchObject({
      identityFileConfigured: true,
      identityFileName: 'preserve.key',
    });
    expect(JSON.stringify(result)).not.toContain('/Users/example/.ssh/preserve.key');
  });

  it('keeps a live endpoint connected when UPDATE cannot write', async () => {
    const current = host('managed');
    await getRemoteSshPool().hydrate([current]);
    const live = getRemoteSshPool().get(current.id)!;
    const disconnect = vi.spyOn(live, 'disconnect').mockResolvedValue();
    mocks.updateManagedHostFields.mockRejectedValueOnce(
      new Error('EACCES: cannot write /Users/example/.ssh/cindy.conf'),
    );

    const error = await handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...current,
      hostname: '192.0.2.99',
      displayName: current.id,
    }).catch((caught) => caught);

    expect(error).toMatchObject({ code: 'SSH_CONFIG_IO_FAILED' });
    expect(error.message).not.toContain('/Users/example/.ssh/cindy.conf');

    expect(disconnect).not.toHaveBeenCalled();
    expect(live.config.hostname).toBe(current.hostname);
  });

  it.each([
    ['UPDATE', mocks.updateManagedHostFields],
    ['REMOVE', mocks.removeManagedHost],
  ] as const)('maps a concurrent managed-file change during %s without mutating runtime state', async (operation, writer) => {
    const current = host(`concurrent-${operation.toLowerCase()}`);
    await getRemoteSshPool().hydrate([current]);
    const live = getRemoteSshPool().get(current.id)!;
    const disconnect = vi.spyOn(live, 'disconnect').mockResolvedValue();
    const conflict = new Error('config changed') as Error & { code?: string };
    conflict.code = 'SSH_CONFIG_CONCURRENT_MODIFICATION';
    writer.mockRejectedValueOnce(conflict);

    const request = operation === 'UPDATE'
      ? handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
          ...current,
          hostname: '192.0.2.199',
          displayName: current.id,
        })
      : handler(REMOTE_SSH_INVOKE.REMOVE)({}, { id: current.id });
    await expect(request).rejects.toMatchObject({
      code: 'SSH_CONFIG_CONCURRENT_MODIFICATION',
    });
    expect(disconnect).not.toHaveBeenCalled();
    expect(mocks.patchPref).not.toHaveBeenCalled();
    expect(mocks.removePref).not.toHaveBeenCalled();
    expect(getRemoteSshPool().get(current.id)).toBe(live);
  });

  it('rejects a missing managed write token as an internal contract error', async () => {
    const current = host('missing-write-token');
    await getRemoteSshPool().hydrate([current]);
    mocks.readSshConfigDetailed.mockResolvedValueOnce({
      hosts: [current],
      diagnostic: null,
      warnings: [],
    });

    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...current,
      hostname: '192.0.2.188',
      displayName: current.id,
    })).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain('a'.repeat(64));
  });

  it('keeps database details out of IPC and the remote-ssh log scope', async () => {
    const current = host('db-failure');
    await getRemoteSshPool().hydrate([current]);
    const sensitive = 'SQL SELECT secret FROM sessions at /Users/alice/cindy.db value=private';
    mocks.dbLimit.mockRejectedValueOnce(Object.assign(new Error(sensitive), {
      code: 'SQLITE_BUSY',
    }));

    const error = await handler(REMOTE_SSH_INVOKE.REMOVE)({}, { id: current.id })
      .catch((caught) => caught);
    expect(error).toMatchObject({ code: 'INTERNAL' });
    expect(error.message).not.toContain(sensitive);
    expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain(sensitive);
    expect(JSON.stringify(mocks.logWarn.mock.calls)).toContain('SQLITE_BUSY');
    expect(mocks.removeManagedHost).not.toHaveBeenCalled();
  });

  it.each([
    ['a thrown filesystem error', () => {
      mocks.readSshConfigDetailed.mockRejectedValueOnce(
        new Error('EACCES: cannot read /Users/example/.ssh/config'),
      );
    }],
    ['a returned diagnostic', () => {
      mocks.readSshConfigDetailed.mockResolvedValueOnce({
        hosts: [],
        diagnostic: {
          path: '/Users/example/.ssh/included.conf',
          kind: 'io',
          message: 'EACCES: cannot read /Users/example/.ssh/included.conf',
          recoveryHint: 'fix permissions',
        },
        warnings: [],
      });
    }],
  ])('does not expose local paths when config preflight returns %s', async (_label, failRead) => {
    const current = host('private-path');
    await getRemoteSshPool().hydrate([current]);
    failRead();

    const error = await handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...current,
      hostname: '192.0.2.199',
      displayName: current.id,
    }).catch((caught) => caught);

    expect(error).toMatchObject({ code: 'SSH_CONFIG_IO_FAILED' });
    expect(error.message).not.toContain('/Users/example');
    expect(error.message).not.toContain('EACCES');
  });

  it('keeps existing aliases connected when ADD writes but refresh fails', async () => {
    const existing = host('existing');
    await getRemoteSshPool().hydrate([existing]);
    const live = getRemoteSshPool().get(existing.id)!;
    const disconnect = vi.spyOn(live, 'disconnect').mockResolvedValue();
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([existing]))
      .mockResolvedValueOnce(failedRead());

    await expect(handler(REMOTE_SSH_INVOKE.ADD)({}, {
      id: 'new-host',
      hostname: '192.0.2.77',
      user: 'developer',
    })).rejects.toMatchObject({ code: 'SSH_CONFIG_RELOAD_REQUIRED' });

    expect(disconnect).not.toHaveBeenCalled();
    expect(getRemoteSshPool().get(existing.id)).toBe(live);
    expect(getRemoteSshPool().get('new-host')).toBeUndefined();
    expect(mocks.patchPref).toHaveBeenCalledWith('new-host', {
      displayName: 'new-host',
    });
  });

  it('rejects an ADD when the newly introduced alias is no longer Cindy-owned', async () => {
    const conflicting = host('new-host', { managedByCindy: false });
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([]))
      .mockResolvedValueOnce(successfulRead([conflicting]));

    await expect(handler(REMOTE_SSH_INVOKE.ADD)({}, {
      id: conflicting.id,
      hostname: conflicting.hostname,
      user: conflicting.user,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(mocks.rollbackAdd).toHaveBeenCalledOnce();
    expect(mocks.patchPref).not.toHaveBeenCalled();
    expect(getRemoteSshPool().get(conflicting.id)).toBeUndefined();
  });

  it('does not report ADD success when the managed-file rollback cannot be confirmed', async () => {
    const conflicting = host('rollback-unknown', { managedByCindy: false });
    mocks.rollbackAdd.mockResolvedValueOnce(false);
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([]))
      .mockResolvedValueOnce(successfulRead([conflicting]));

    await expect(handler(REMOTE_SSH_INVOKE.ADD)({}, {
      id: conflicting.id,
      hostname: conflicting.hostname,
      user: conflicting.user,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(mocks.rollbackAdd).toHaveBeenCalledOnce();
    expect(mocks.patchPref).not.toHaveBeenCalled();
    expect(getRemoteSshPool().get(conflicting.id)).toBeUndefined();
  });

  it('reports a stable partial-success code when ADD commits but local prefs cannot be written', async () => {
    const added = host('prefs-failed');
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([]))
      .mockResolvedValueOnce(successfulRead([added]));
    mocks.patchPref.mockImplementationOnce(() => {
      throw new Error('userData is read-only');
    });

    await expect(handler(REMOTE_SSH_INVOKE.ADD)({}, {
      id: added.id,
      hostname: added.hostname,
      user: added.user,
      displayName: 'Friendly name',
    })).rejects.toMatchObject({ code: 'SSH_HOST_PREFS_WRITE_FAILED' });

    expect(mocks.addManagedHostWithInclude).toHaveBeenCalledOnce();
    expect(getRemoteSshPool().get(added.id)?.config.id).toBe(added.id);
  });

  it('reports an ownership error when the existing managed SSH file is unclaimed', async () => {
    const ownershipError = new Error('existing managed SSH config is not owned by Cindy') as Error & { code?: string };
    ownershipError.code = 'SSH_CONFIG_OWNERSHIP_REQUIRED';
    mocks.addManagedHostWithInclude.mockRejectedValueOnce(ownershipError);

    await expect(handler(REMOTE_SSH_INVOKE.ADD)({}, {
      id: 'unclaimed-file',
      hostname: '192.0.2.73',
      user: 'developer',
    })).rejects.toMatchObject({ code: 'SSH_CONFIG_OWNERSHIP_REQUIRED' });
    expect(mocks.patchPref).not.toHaveBeenCalled();
  });

  it('reports a stable local-prefs error instead of a raw filesystem failure on UPDATE', async () => {
    const external = host('prefs-only', { managedByCindy: false });
    await getRemoteSshPool().hydrate([external]);
    mocks.patchPref.mockImplementationOnce(() => {
      throw new Error('rename failed');
    });

    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...external,
      displayName: 'Unsaved name',
    })).rejects.toMatchObject({ code: 'SSH_HOST_PREFS_WRITE_FAILED' });

    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
    expect(getRemoteSshPool().get(external.id)).toBeTruthy();
  });

  it('disconnects only the target when UPDATE writes but refresh fails', async () => {
    const target = host('target');
    const other = host('other');
    await getRemoteSshPool().hydrate([target, other]);
    const targetLive = getRemoteSshPool().get(target.id)!;
    const otherLive = getRemoteSshPool().get(other.id)!;
    const targetDisconnect = vi.spyOn(targetLive, 'disconnect').mockResolvedValue();
    const otherDisconnect = vi.spyOn(otherLive, 'disconnect').mockResolvedValue();
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([target, other]))
      .mockResolvedValueOnce(failedRead());

    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...target,
      hostname: '192.0.2.88',
      displayName: target.id,
    })).rejects.toMatchObject({ code: 'SSH_CONFIG_RELOAD_REQUIRED' });

    expect(targetDisconnect).toHaveBeenCalledTimes(1);
    expect(otherDisconnect).not.toHaveBeenCalled();
    expect(targetLive.config.hostname).toBe(target.hostname);
    expect(mocks.patchPref).toHaveBeenCalledWith(target.id, {
      displayName: target.id,
    });
  });

  it('disconnects only the target when REMOVE writes but refresh fails', async () => {
    const target = host('remove-me');
    const other = host('keep-me');
    await getRemoteSshPool().hydrate([target, other]);
    const targetLive = getRemoteSshPool().get(target.id)!;
    const otherLive = getRemoteSshPool().get(other.id)!;
    const targetDisconnect = vi.spyOn(targetLive, 'disconnect').mockResolvedValue();
    const otherDisconnect = vi.spyOn(otherLive, 'disconnect').mockResolvedValue();
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([target, other]))
      .mockResolvedValueOnce(failedRead());

    await expect(handler(REMOTE_SSH_INVOKE.REMOVE)({}, { id: target.id }))
      .rejects.toMatchObject({ code: 'SSH_CONFIG_RELOAD_REQUIRED' });

    expect(targetDisconnect).toHaveBeenCalledTimes(1);
    expect(otherDisconnect).not.toHaveBeenCalled();
    expect(getRemoteSshPool().get(target.id)).toBe(targetLive);
    expect(mocks.removePref).toHaveBeenCalledWith(target.id);
    expect(mocks.clearAgentProxy).toHaveBeenCalledWith(target.id);
    expect(mocks.removeMcpPref).toHaveBeenCalledWith(target.id);
  });

  it('waits for asynchronous MCP cleanup and preserves removal on persistence failure', async () => {
    const target = host('remove-async-cleanup');
    await getRemoteSshPool().hydrate([target]);
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([target]))
      .mockResolvedValue(successfulRead([]));
    let rejectCleanup!: (error: Error) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const cleanup = new Promise<void>((_, reject) => { rejectCleanup = reject; });
    mocks.removeMcpPref.mockImplementationOnce(() => { entered(); return cleanup; });
    let settled = false;
    const removal = handler(REMOTE_SSH_INVOKE.REMOVE)({}, { id: target.id });
    void removal.then(() => { settled = true; }, () => { settled = true; });
    await Promise.race([started, removal]);
    expect(settled).toBe(false);
    rejectCleanup(new Error('synthetic prefs write failure'));
    await expect(removal).resolves.toEqual({ ok: true });
    expect(mocks.removeManagedHost.mock.calls[0]?.[0]).toBe(target.id);
    expect(mocks.clearAgentProxy).toHaveBeenCalledWith(target.id);
  });

  it('fences the old endpoint before slow asynchronous MCP persistence finishes', async () => {
    const target = host('slow-endpoint-prefs');
    const other = host('unaffected-endpoint');
    const updated = { ...target, hostname: '192.0.2.99' };
    await getRemoteSshPool().hydrate([target, other]);
    const oldHost = getRemoteSshPool().get(target.id)!;
    const disconnect = vi.spyOn(oldHost, 'disconnect');
    const otherDisconnect = vi.spyOn(getRemoteSshPool().get(other.id)!, 'disconnect');
    let committed = false;
    mocks.updateManagedHostFields.mockImplementationOnce(async () => { committed = true; });
    mocks.readSshConfigDetailed.mockImplementation(async () => successfulRead(
      committed ? [updated, other] : [target, other],
    ));
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    mocks.invalidateMcpEndpoint.mockImplementationOnce(() => { entered(); return pending; });
    const update = handler(REMOTE_SSH_INVOKE.UPDATE)({}, { ...updated, displayName: target.id });
    try {
      await Promise.race([started, update]);
      expect(disconnect).toHaveBeenCalledOnce();
      expect(otherDisconnect).not.toHaveBeenCalled();
    } finally {
      release();
      await update;
    }
    expect(getRemoteSshPool().get(target.id)?.config.hostname).toBe(updated.hostname);
  });

  it('still disconnects the target when endpoint cleanup fails after UPDATE writes', async () => {
    const target = host('cleanup-failure');
    await getRemoteSshPool().hydrate([target]);
    const targetLive = getRemoteSshPool().get(target.id)!;
    const disconnect = vi.spyOn(targetLive, 'disconnect').mockResolvedValue();
    mocks.invalidateMcpEndpoint.mockRejectedValueOnce(new Error('prefs disk unavailable'));

    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...target,
      hostname: '192.0.2.89',
      displayName: target.id,
    })).rejects.toMatchObject({ code: 'SSH_CONFIG_RELOAD_REQUIRED' });

    expect(mocks.updateManagedHostFields).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(getRemoteSshPool().get(target.id)).toBe(targetLive);
    expect(targetLive.config.hostname).toBe(target.hostname);
  });

  it('rejects external connection edits but allows local preference edits', async () => {
    const external = host('external', { managedByCindy: false });
    await getRemoteSshPool().hydrate([external]);

    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...external,
      hostname: '192.0.2.111',
      displayName: 'Renamed',
    })).rejects.toMatchObject({ code: 'SSH_CONFIG_OWNERSHIP_REQUIRED' });
    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();

    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...external,
      displayName: 'Renamed',
      agentProxy: null,
    })).resolves.toMatchObject({
      host: { config: { id: external.id } },
    });
    expect(mocks.patchPref).toHaveBeenCalledWith(external.id, {
      displayName: 'Renamed',
      agentProxy: null,
    });
    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
  });

  it('refuses UPDATE when the latest disk graph no longer uniquely owns the alias', async () => {
    const managed = host('duplicate-update');
    await getRemoteSshPool().hydrate([managed]);
    mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([
      { ...managed, managedByCindy: false },
    ]));

    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      ...managed,
      hostname: '192.0.2.200',
      displayName: managed.id,
    })).rejects.toMatchObject({ code: 'SSH_CONFIG_OWNERSHIP_REQUIRED' });

    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
  });

  it('refuses REMOVE when the latest disk graph no longer uniquely owns the alias', async () => {
    const managed = host('duplicate-remove');
    await getRemoteSshPool().hydrate([managed]);
    mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([
      { ...managed, managedByCindy: false },
    ]));

    await expect(handler(REMOTE_SSH_INVOKE.REMOVE)({}, { id: managed.id }))
      .rejects.toMatchObject({ code: 'SSH_CONFIG_OWNERSHIP_REQUIRED' });

    expect(mocks.removeManagedHost).not.toHaveBeenCalled();
    expect(mocks.removePref).not.toHaveBeenCalled();
  });
});

describe('hosts for the person\'s own devices', () => {
  const spec = (overrides: Partial<PinnedDeviceHostSpec> = {}): PinnedDeviceHostSpec => ({
    alias: 'cindy-studio',
    displayName: 'Studio',
    previousDisplayName: null,
    hostname: '203.0.113.7',
    port: 22,
    user: 'ubuntu',
    identityFile: '/profile/owners/abc/ssh-access/id_ed25519',
    hostKeyAlias: 'cindy-device-abc123',
    userKnownHostsFile: '~/.ssh/cindy_known_hosts',
    hostKeyFingerprint: 'SHA256:pinned-first',
    ...overrides,
  });
  const onDisk = (value: PinnedDeviceHostSpec) => host(value.alias, {
    hostname: value.hostname, port: value.port, user: value.user, authMethod: 'key', identityFile: value.identityFile,
    hostKeyAlias: value.hostKeyAlias, strictHostKeyChecking: true,
  });

  it('pins the key under its alias, adds and updates the block, and never writes a deleted or foreign alias', async () => {
    const first = spec();
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([]))
      .mockResolvedValueOnce(successfulRead([onDisk(first)]));
    await expect(upsertPinnedDeviceHost(first, { expectPresent: false })).resolves.toBe('created');
    expect(mocks.addManagedHostWithInclude).toHaveBeenCalledWith(expect.objectContaining({
      id: 'cindy-studio', authMethod: 'key', identityFile: first.identityFile, hostKeyAlias: 'cindy-device-abc123',
      userKnownHostsFile: '~/.ssh/cindy_known_hosts', strictHostKeyChecking: true, managedByCindy: true,
    }), expect.any(String), expect.any(String));
    expect(await getRemoteSshHostKeyStore().get('cindy-device-abc123')).toBe('SHA256:pinned-first');
    expect(mocks.patchPref).toHaveBeenCalledWith('cindy-studio', { displayName: 'Studio' });

    const moved = spec({ hostname: '203.0.113.9', hostKeyFingerprint: 'SHA256:pinned-second' });
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([onDisk(first)]))
      .mockResolvedValueOnce(successfulRead([onDisk(moved)]));
    await expect(upsertPinnedDeviceHost(moved, { expectPresent: true })).resolves.toBe('updated');
    expect(mocks.updateManagedHostFields).toHaveBeenCalledWith(
      expect.objectContaining({ hostname: '203.0.113.9', hostKeyAlias: 'cindy-device-abc123', strictHostKeyChecking: true }),
      expect.any(String), 'a'.repeat(64),
    );
    expect(await getRemoteSshHostKeyStore().get('cindy-device-abc123')).toBe('SHA256:pinned-second');

    mocks.addManagedHostWithInclude.mockClear();
    mocks.updateManagedHostFields.mockClear();
    mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([]));
    await expect(upsertPinnedDeviceHost(spec({ hostKeyFingerprint: 'SHA256:after-delete' }), { expectPresent: true })).resolves.toBe('missing');
    for (const foreign of [host('cindy-studio', { managedByCindy: false }), host('cindy-studio')]) {
      mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([foreign]));
      await expect(upsertPinnedDeviceHost(spec({ hostKeyFingerprint: 'SHA256:foreign' }), { expectPresent: false })).resolves.toBe('alias-taken');
    }
    expect(mocks.addManagedHostWithInclude).not.toHaveBeenCalled();
    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
    expect(await getRemoteSshHostKeyStore().get('cindy-device-abc123')).toBe('SHA256:pinned-second');
  });

  it('on a first write, leaves the same device\'s host another profile keeps with its key still here, and takes one whose key is gone', async () => {
    const otherProfile = mkdtempSync(join(tmpdir(), 'cindy-other-profile-'));
    try {
      const otherKey = join(otherProfile, 'id_ed25519');
      writeFileSync(otherKey, 'another profile\'s key');
      const theirs = spec({ identityFile: otherKey });
      mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([onDisk(theirs)]));
      await expect(upsertPinnedDeviceHost(spec(), { expectPresent: false })).resolves.toBe('alias-taken');
      expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();

      mocks.readSshConfigDetailed
        .mockResolvedValueOnce(successfulRead([onDisk(theirs)]))
        .mockResolvedValueOnce(successfulRead([onDisk(spec())]));
      await expect(upsertPinnedDeviceHost(spec(), { expectPresent: true })).resolves.toBe('updated');
      mocks.updateManagedHostFields.mockClear();

      rmSync(otherKey);
      mocks.readSshConfigDetailed
        .mockResolvedValueOnce(successfulRead([onDisk(theirs)]))
        .mockResolvedValueOnce(successfulRead([onDisk(spec())]));
      await expect(upsertPinnedDeviceHost(spec(), { expectPresent: false })).resolves.toBe('updated');
      expect(mocks.updateManagedHostFields).toHaveBeenCalledWith(
        expect.objectContaining({ identityFile: spec().identityFile, hostKeyAlias: 'cindy-device-abc123' }),
        expect.any(String), 'a'.repeat(64),
      );
    } finally {
      rmSync(otherProfile, { recursive: true, force: true });
    }
  });

  it('reports a device host\'s key pinned only when its block requires a known key and Cindy\'s store holds one', async () => {
    const store = getRemoteSshHostKeyStore();
    const pinned = onDisk(spec({ alias: 'cindy-cloud', hostKeyAlias: 'cindy-device-cloud01' }));
    const unpinned = onDisk(spec({ alias: 'cindy-mini', hostKeyAlias: 'cindy-device-mini01' }));
    const { strictHostKeyChecking: _strict, ...lax } = onDisk(spec({ alias: 'cindy-lax', hostKeyAlias: 'cindy-device-lax01' }));
    await store.pin('cindy-device-cloud01', 'SHA256:cloud', null);
    await store.pin('cindy-device-lax01', 'SHA256:lax', null);
    const hosts = [pinned, unpinned, lax, host('dev-server')];
    await getRemoteSshPool().hydrate(hosts);
    mocks.readSshConfigDetailed.mockImplementation(async () => successfulRead(hosts));
    const listed = await handler(REMOTE_SSH_INVOKE.LIST)({});
    expect(listed.hosts.filter((entry: { hostKeyPinned?: true }) => entry.hostKeyPinned).map((entry: { config: { id: string } }) => entry.config.id))
      .toEqual(['cindy-cloud']);

    mocks.send.mockClear();
    await expect(upsertPinnedDeviceHost(spec({ alias: 'cindy-mini', hostKeyAlias: 'cindy-device-mini01', hostKeyFingerprint: 'SHA256:mini' }), { expectPresent: true }))
      .resolves.toBe('unchanged');
    expect(mocks.send).toHaveBeenCalledWith(REMOTE_SSH_PUSH.STATUS_CHANGED, expect.objectContaining({
      config: expect.objectContaining({ id: 'cindy-mini' }), hostKeyPinned: true,
    }));
  });

  it('refuses Settings edits of a device host\'s connection, labels it on LIST, tells the controller of its removal and keeps it out of setup', async () => {
    const device = onDisk(spec());
    const ordinary = host('dev-server');
    await getRemoteSshPool().hydrate([device, ordinary]);
    mocks.readSshConfigDetailed.mockImplementation(async () => successfulRead([device, ordinary]));
    await expect(handler(REMOTE_SSH_INVOKE.UPDATE)({}, {
      id: device.id, displayName: 'Studio', hostname: '198.51.100.1', port: 22, user: 'ubuntu', authMethod: 'key', identityFileUnchanged: true,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
    await updateRemoteSshHost({ id: device.id, displayName: '我的云主机' }, { patch: true });
    expect(mocks.patchPref).toHaveBeenCalledWith(device.id, expect.objectContaining({ displayName: '我的云主机' }));

    setRemoteSshDeviceHostResolver((hostId) => (hostId === device.id ? { deviceId: 'abc123', available: false } : null));
    try {
      const listed = await handler(REMOTE_SSH_INVOKE.LIST)({});
      const byId = new Map(listed.hosts.map((entry: { config: { id: string } }) => [entry.config.id, entry]));
      expect(byId.get(device.id)).toMatchObject({ device: { deviceId: 'abc123', available: false } });
      expect(byId.get(ordinary.id)).not.toHaveProperty('device');
      expect((await listSetupSshHosts()).map((entry) => entry.id)).toEqual([ordinary.id]);
    } finally {
      setRemoteSshDeviceHostResolver(null);
    }

    const removed = vi.fn();
    const stop = onRemoteSshHostRemoved(removed);
    try {
      mocks.readSshConfigDetailed
        .mockResolvedValueOnce(successfulRead([device, ordinary]))
        .mockResolvedValueOnce(successfulRead([ordinary]));
      await removeRemoteSshHost({ id: device.id });
      expect(removed).toHaveBeenCalledExactlyOnceWith(device.id);
    } finally {
      stop();
    }
  });

  it('checks known-hosts under HostKeyAlias (not hostname:port) when verifying whether a pinned host key is known', async () => {
    const store = getRemoteSshHostKeyStore();
    await store.pin('cindy-device-known01', 'SHA256:known-alias', null);
    await store.set('203.0.113.50:22', 'SHA256:address-only');

    await expect(isRemoteHostKeyKnown('203.0.113.40', 22, 'cindy-device-known01')).resolves.toBe(true);
    await expect(isRemoteHostKeyKnown('203.0.113.50', 22, 'cindy-device-unpinned01')).resolves.toBe(false);
    await expect(isRemoteHostKeyKnown('203.0.113.50', 22)).resolves.toBe(true);
    await expect(isRemoteHostKeyKnown('203.0.113.40', 22)).resolves.toBe(false);

    const raw = JSON.parse(readFileSync(store.filePath, 'utf8')) as Record<string, string>;
    delete raw['cindy-device-known01'];
    writeFileSync(store.filePath, JSON.stringify(raw, null, 2));
    await expect(isRemoteHostKeyKnown('203.0.113.40', 22, 'cindy-device-known01')).resolves.toBe(false);
  });

  it('invalidates the live host runtime when upsertPinnedDeviceHost rotates the pinned fingerprint on unchanged address fields', async () => {
    const initial = spec({
      alias: 'cindy-rekey',
      hostKeyAlias: 'cindy-device-rekey01',
      hostKeyFingerprint: 'SHA256:rekey-first',
    });
    const hostOnDisk = onDisk(initial);
    await getRemoteSshHostKeyStore().pin(initial.hostKeyAlias, initial.hostKeyFingerprint, null);
    await getRemoteSshPool().hydrate([hostOnDisk]);
    const poolHost = getRemoteSshPool().get(initial.alias)!;
    const disconnect = vi.spyOn(poolHost, 'disconnect').mockResolvedValue();

    mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([hostOnDisk]));
    await expect(upsertPinnedDeviceHost(initial, { expectPresent: true })).resolves.toBe('unchanged');
    expect(disconnect).not.toHaveBeenCalled();

    const rotated = spec({
      alias: 'cindy-rekey',
      hostKeyAlias: 'cindy-device-rekey01',
      hostKeyFingerprint: 'SHA256:rekey-second',
    });
    mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([hostOnDisk]));
    await expect(upsertPinnedDeviceHost(rotated, { expectPresent: true })).resolves.toBe('unchanged');
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(await getRemoteSshHostKeyStore().get(initial.hostKeyAlias)).toBe('SHA256:rekey-second');

    vi.spyOn(poolHost, 'getStatus').mockReturnValue('ready');
    const connectSpy = vi.spyOn(getRemoteSshPool(), 'connect').mockResolvedValueOnce(undefined);
    await expect(ensureRemoteHostReady(initial.alias, { allowFirstTrust: false })).resolves.toBeUndefined();
    expect(connectSpy).toHaveBeenCalledExactlyOnceWith(initial.alias, { allowFirstTrust: false });
    connectSpy.mockRestore();
  });
  it('still disconnects and refreshes committed update and remove edits if the calling window closes mid-flight', async () => {
    const initial = host('close-update', { hostname: '192.0.2.61' });
    const updated = host('close-update', { hostname: '192.0.2.62' });
    await getRemoteSshPool().hydrate([initial]);
    const poolHost = getRemoteSshPool().get(initial.id)!;
    const disconnect = vi.spyOn(poolHost, 'disconnect').mockResolvedValue();
    let windowOpen = true;
    const docCheck = () => {
      if (!windowOpen) throw Object.assign(new Error('[PERMISSION_DENIED] window closed'), { code: 'PERMISSION_DENIED' });
    };
    const ownerCheck = () => {};
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([initial]))
      .mockResolvedValueOnce(successfulRead([updated]));
    mocks.updateManagedHostFields.mockImplementationOnce(async () => {
      windowOpen = false;
    });
    await expect(updateRemoteSshHost(updated, {}, docCheck, ownerCheck)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(disconnect).toHaveBeenCalled();
    expect(getRemoteSshPool().get(initial.id)?.config.hostname).toBe('192.0.2.62');
    expect(mocks.patchPref).toHaveBeenCalledWith(initial.id, expect.objectContaining({ displayName: initial.id }));

    const target = host('close-remove', { hostname: '192.0.2.63' });
    await getRemoteSshPool().hydrate([target]);
    const removeHost = getRemoteSshPool().get(target.id)!;
    const removeDisconnect = vi.spyOn(removeHost, 'disconnect').mockResolvedValue();
    const removedListener = vi.fn();
    const stopListener = onRemoteSshHostRemoved(removedListener);
    windowOpen = true;
    try {
      mocks.readSshConfigDetailed
        .mockResolvedValueOnce(successfulRead([target]))
        .mockResolvedValueOnce(successfulRead([]));
      mocks.removeManagedHost.mockImplementationOnce(async () => {
        windowOpen = false;
      });
      await expect(removeRemoteSshHost({ id: target.id }, docCheck, ownerCheck)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(removeDisconnect).toHaveBeenCalled();
      expect(getRemoteSshPool().get(target.id)).toBeUndefined();
      expect(mocks.removePref).toHaveBeenCalledWith(target.id);
      expect(removedListener).toHaveBeenCalledExactlyOnceWith(target.id);
    } finally {
      stopListener();
    }
  });

  it('passes scopeCurrent as the add rollback guard and rolls back ownership conflicts after window closure', async () => {
    const added = host('close-add', { hostname: '192.0.2.67' });
    let windowOpen = true;
    const docCheck = () => {
      if (!windowOpen) throw Object.assign(new Error('[PERMISSION_DENIED] window closed'), { code: 'PERMISSION_DENIED' });
    };
    const ownerCheck = vi.fn();
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([]))
      .mockResolvedValueOnce(successfulRead([host(added.id, { managedByCindy: false })]));
    mocks.addManagedHostWithInclude.mockImplementationOnce(async (_cfg, _main, _managed, _assertCurrent, assertRollback) => {
      windowOpen = false;
      return {
        rollback: async () => {
          assertRollback?.();
          return mocks.rollbackAdd();
        },
      };
    });
    await expect(addRemoteSshHost(added, docCheck, ownerCheck)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(mocks.addManagedHostWithInclude).toHaveBeenCalledWith(
      expect.objectContaining({ id: added.id }),
      '/virtual/.ssh/config',
      '/virtual/.ssh/cindy.conf',
      expect.any(Function),
      ownerCheck,
    );
    expect(ownerCheck).toHaveBeenCalled();
    expect(mocks.rollbackAdd).toHaveBeenCalledTimes(1);
    expect(mocks.patchPref).not.toHaveBeenCalled();
  });

  it('throws SSH_CONFIG_RELOAD_REQUIRED after disconnecting when refresh fails on a live window', async () => {
    const initial = host('reload-err', { hostname: '192.0.2.64' });
    const updated = host('reload-err', { hostname: '192.0.2.65' });
    await getRemoteSshPool().hydrate([initial]);
    const poolHost = getRemoteSshPool().get(initial.id)!;
    const disconnect = vi.spyOn(poolHost, 'disconnect').mockResolvedValue();
    mocks.readSshConfigDetailed
      .mockResolvedValueOnce(successfulRead([initial]))
      .mockResolvedValueOnce(failedRead());
    await expect(updateRemoteSshHost(updated, {}, () => {}, () => {})).rejects.toMatchObject({
      code: 'SSH_CONFIG_RELOAD_REQUIRED',
    });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    [REMOTE_SSH_INVOKE.STAT_REMOTE_PATH, 'SSH_EXEC_FAILED'],
    [REMOTE_SSH_INVOKE.MKDIR_P_REMOTE, 'SSH_EXEC_FAILED'],
    [REMOTE_SSH_INVOKE.LIST_REMOTE_DIR, 'SSH_REMOTE_LS_FAILED'],
  ])('%s preserves SSH_NOT_CONNECTED and PERMISSION_DENIED instead of rewrapping them', async (channel, wrappedCode) => {
    const target = host('path-codes', { hostname: '192.0.2.66' });
    await getRemoteSshPool().hydrate([target]);
    const poolHost = getRemoteSshPool().get(target.id)!;

    await expect(handler(channel)({}, { id: target.id, path: '/srv/app' })).rejects.toMatchObject({
      code: 'SSH_NOT_CONNECTED',
    });

    const closingFrame = {};
    const closingSender = Object.assign(new EventEmitter(), { mainFrame: closingFrame });
    const closingEvent = { senderFrame: closingFrame, sender: closingSender };
    vi.spyOn(poolHost, 'getStatus').mockReturnValue('ready');
    vi.spyOn(poolHost, 'captureReadyHostKey').mockImplementationOnce(async () => {
      closingSender.emit('destroyed');
      return { fingerprint: 'SHA256:fixture', assertCurrent: () => {} };
    });
    await expect(handler(channel)(closingEvent, { id: target.id, path: '/srv/app' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });

    vi.spyOn(poolHost, 'captureReadyHostKey').mockResolvedValueOnce({
      fingerprint: 'SHA256:fixture',
      assertCurrent: () => {},
    });
    vi.spyOn(poolHost, 'exec').mockResolvedValueOnce({ stdout: '', stderr: 'boom', exitCode: 1, signal: null });
    await expect(handler(channel)({}, { id: target.id, path: '/srv/app' })).rejects.toMatchObject({
      code: wrappedCode,
    });
  });
});

describe('inline install command', () => {
  it('is registered by its own window registrar and checks the sender', async () => {
    expect(mocks.handlers.has(REMOTE_SSH_INVOKE.BUILD_INSTALL_CMD_INLINE)).toBe(false);
    registerRemoteSshInstallCommandIpc();
    registerRemoteSshInstallCommandIpc();
    const event = { sender: {} };
    const result = await handler(REMOTE_SSH_INVOKE.BUILD_INSTALL_CMD_INLINE)(event, {
      user: ' dev ', hostname: ' box.fixture ', pubkeyPath: '/keys/id.pub', port: 70000,
    });
    expect(assertTrustedAppRendererEvent).toHaveBeenCalledWith(event);
    expect(result).toEqual({ command: expect.stringContaining('box.fixture'), platform: process.platform });
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => { throw new Error('untrusted'); });
    await expect(handler(REMOTE_SSH_INVOKE.BUILD_INSTALL_CMD_INLINE)({ sender: {} }, {
      user: 'dev', hostname: 'box.fixture', pubkeyPath: '/keys/id.pub',
    })).rejects.toThrow('untrusted');
  });
});

describe('~/.ssh writes shared with an attached Host', () => {
  it('runs every SSH directory writer inside the cross-process lock and writes nothing while another process holds it', async () => {
    const target = host('locked-target');
    await getRemoteSshPool().hydrate([target]);
    mocks.readSshConfigDetailed.mockImplementation(async () => successfulRead([target]));
    const store = getRemoteSshHostKeyStore();
    const before = await store.readSnapshot();
    const actual = await vi.importActual<typeof import('../sshDirectoryWriterLockCore.js')>('../sshDirectoryWriterLockCore.js');
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>(resolve => { entered = resolve; });
    const holder = actual.withSshDirectoryWriterLock(async () => {
      entered();
      await new Promise<void>(resolve => { release = resolve; });
    }, { lockPath: join(mocks.userData, 'home', '.cindy', '.locks', 'ssh-directory-writer.lock') });
    await held;
    mocks.lockWaitMs = 50;
    const device = {
      alias: 'cindy-locked', displayName: 'Locked', previousDisplayName: null, hostname: '203.0.113.20', port: 22,
      user: 'ubuntu', identityFile: '/profile/ssh-access/id_ed25519', hostKeyAlias: 'cindy-device-locked',
      userKnownHostsFile: '~/.ssh/cindy_known_hosts', hostKeyFingerprint: 'SHA256:locked',
    } satisfies PinnedDeviceHostSpec;
    try {
      for (const write of [
        () => addRemoteSshHost({ id: 'locked-new', hostname: '192.0.2.50', user: 'developer' }),
        () => updateRemoteSshHost({ ...target, hostname: '192.0.2.51', displayName: target.id }),
        () => removeRemoteSshHost({ id: target.id }),
        () => upsertPinnedDeviceHost(device, { expectPresent: false }),
        () => renamePinnedDeviceHost(target.id, device),
      ]) await expect(write()).rejects.toMatchObject({ code: 'SSH_CONFIG_CONCURRENT_MODIFICATION' });
    } finally {
      release();
      await holder;
    }
    expect(mocks.addManagedHostWithInclude).not.toHaveBeenCalled();
    expect(mocks.updateManagedHostFields).not.toHaveBeenCalled();
    expect(mocks.removeManagedHost).not.toHaveBeenCalled();
    expect(mocks.patchPref).not.toHaveBeenCalled();
    expect(mocks.removePref).not.toHaveBeenCalled();
    expect(await store.readSnapshot()).toEqual(before);
    expect(getRemoteSshPool().get(target.id)?.config).toEqual(target);

    mocks.lockWaitMs = 12_000;
    const pinned = host(device.alias, { hostname: device.hostname, user: device.user, authMethod: 'key',
      identityFile: device.identityFile, hostKeyAlias: device.hostKeyAlias, strictHostKeyChecking: true });
    mocks.readSshConfigDetailed.mockResolvedValueOnce(successfulRead([target]))
      .mockResolvedValueOnce(successfulRead([target, pinned]));
    await expect(upsertPinnedDeviceHost(device, { expectPresent: false })).resolves.toBe('created');
    expect(mocks.addManagedHostWithInclude).toHaveBeenCalledOnce();
    expect(await store.get(device.hostKeyAlias)).toBe(device.hostKeyFingerprint);
  });
});
