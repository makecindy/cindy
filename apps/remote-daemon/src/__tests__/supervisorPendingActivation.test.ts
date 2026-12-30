import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn((..._args: unknown[]): EventEmitter => {
  throw new Error('Unexpected daemon spawn');
}));

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn,
}));

import { runCli } from '../cli.js';
import { superviseDaemon } from '../service/supervisor.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../upgrade/versionedStore.js';

async function createReleasePayload(
  baseDir: string,
  version: string,
  extra = 'ok',
): Promise<{ dir: string; sha256: string }> {
  const dir = path.join(baseDir, `payload-${version}-${extra}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'daemon.mjs'), `export const version = '${version}';\n`, 'utf8');
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ version, extra }), 'utf8');
  const sha256 = await computeDirectorySha256(dir);
  return { dir, sha256 };
}

async function seedInstalledVersion(
  tmpRoot: string,
  store: VersionedDaemonStore,
  version: string,
): Promise<void> {
  await store.ensureLayout();
  const payload = await createReleasePayload(tmpRoot, version, 'installed');
  await store.stageVersion({
    version,
    sourceDir: payload.dir,
    expectedSha256: payload.sha256,
    runningVersion: '0.0.1',
  });
  await store.activateStagedVersion('0.0.1');
  await store.commitRunningVersion(version);
}

async function stageRelease(
  tmpRoot: string,
  store: VersionedDaemonStore,
  version: string,
  runningVersion: string,
): Promise<{ dir: string; sha256: string }> {
  const payload = await createReleasePayload(tmpRoot, version, 'staged');
  await store.stageVersion({
    version,
    sourceDir: payload.dir,
    expectedSha256: payload.sha256,
    runningVersion,
  });
  return payload;
}

async function readCurrentLinkVersion(store: VersionedDaemonStore): Promise<string | null> {
  try {
    return path.basename(await fs.readlink(store.paths.currentLink));
  } catch {
    return null;
  }
}

function makeFakeChild(exitCode: number): EventEmitter {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  queueMicrotask(() => {
    child.emit('exit', exitCode);
  });
  return child;
}

function parseSpawnedVersionAndScript(call: unknown[]): { script: string; version: string | undefined } {
  const args = call[1] as string[];
  const verIdx = args.indexOf('--version');
  return {
    script: args[0] ?? '',
    version: verIdx >= 0 ? args[verIdx + 1] : undefined,
  };
}

describe('supervisor startup version selection and pending activation rollback', () => {
  let tmpRoot = '';

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sup-pending-'));
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    spawn.mockReset();
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('does not count or blacklist staged B when both pointers stay on A and A crashes twice before committing', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'both-a-crashes'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    const rec = await store.readUpgradeRecord();
    await store.writeUpgradeRecord({
      ...rec,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      pendingCommitVersion: '2.0.0',
      applyAttempts: 0,
    });

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      return makeFakeChild(1);
    });
    expect(await superviseDaemon({ rootDir: store.paths.root, synthetic: true })).toBe(1);
    expect(await superviseDaemon({ rootDir: store.paths.root, synthetic: true })).toBe(1);

    let committedOnThird = false;
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
      });
      void store.commitRunningVersion('1.0.0').then(() => {
        committedOnThird = true;
        child.emit('exit', 0);
      });
      return child;
    });
    expect(await superviseDaemon({ rootDir: store.paths.root, synthetic: true })).toBe(0);
    expect(committedOnThird).toBe(true);

    expect(launches).toHaveLength(3);
    for (const launch of launches) {
      expect(launch.version).toBe('1.0.0');
      expect(launch.script).toContain(path.join('versions', '1.0.0', 'daemon.mjs'));
    }

    const after = await store.readUpgradeRecord();
    expect(after.activeVersion).toBe('1.0.0');
    expect(after.pendingCommitVersion).toBeNull();
    expect(after.applyAttempts).toBe(0);
    expect(after.rolledBackRelease).toBeNull();
    expect(after.stagedVersion).toBe('2.0.0');
    expect(after.stagedSha256).toBe(v2.sha256);
  });

  it('disarms auto-staged B without blacklisting when legacy record has both pointers on A with applyAttempts at limit, allowing manual re-stage', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'legacy-both-a-limit'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    const rec = await store.readUpgradeRecord();
    await store.writeUpgradeRecord({
      ...rec,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      pendingCommitVersion: '2.0.0',
      applyAttempts: 2,
    });

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      return makeFakeChild(0);
    });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.version).toBe('1.0.0');
    expect(launches[0]?.script).toContain(path.join('versions', '1.0.0', 'daemon.mjs'));

    const after = await store.readUpgradeRecord();
    expect(after.activeVersion).toBe('1.0.0');
    expect(after.pendingCommitVersion).toBeNull();
    expect(after.applyAttempts).toBe(0);
    expect(after.rolledBackRelease).toBeNull();
    expect(after.stagedVersion).toBeNull();
    expect(after.stagedSha256).toBeNull();

    const restaged = await store.stageVersion({
      version: '2.0.0',
      sourceDir: v2.dir,
      expectedSha256: v2.sha256,
      runningVersion: '1.0.0',
    });
    expect(restaged.stagedVersion).toBe('2.0.0');
    expect(restaged.stagedSha256).toBe(v2.sha256);
  });

  it('prevents retry loop after a real rollback fails on its final record write, and aborts if disarming fails', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'rollback-final-write-fail'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    const rec = await store.readUpgradeRecord();
    await store.writeUpgradeRecord({ ...rec, applyAttempts: 2 });

    const origRename = fs.rename.bind(fs);
    const recordWriteErr = Object.assign(new Error('ENOSPC writing rollback record'), { code: 'ENOSPC' });
    const failFinalWrite = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === store.paths.upgradeStateFile) throw recordWriteErr;
      return origRename(oldPath, newPath);
    });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toBe(recordWriteErr);
    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
    expect(await store.readActiveVersion()).toBe('1.0.0');
    expect((await store.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
    expect((await store.readUpgradeRecord()).stagedVersion).toBe('2.0.0');

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toBe(recordWriteErr);
    expect(spawn).not.toHaveBeenCalled();
    expect((await store.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
    failFinalWrite.mockRestore();

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      return makeFakeChild(0);
    });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
    expect(launches.map((l) => l.version)).toEqual(['1.0.0']);
    const disarmed = await store.readUpgradeRecord();
    expect(disarmed.pendingCommitVersion).toBeNull();
    expect(disarmed.stagedVersion).toBeNull();
    expect(disarmed.rolledBackRelease).toBeNull();
  });

  it('reconciles currentLink back to A when JSON points to A and link points to B, keeping staged B', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'split-json-a-link-b'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    await fs.writeFile(store.paths.currentPointerFile, `${JSON.stringify({ version: '1.0.0' }, null, 2)}\n`, 'utf8');

    expect(await readCurrentLinkVersion(store)).toBe('2.0.0');
    expect(await store.readActiveVersion()).toBe('1.0.0');

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
      });
      void store.commitRunningVersion('1.0.0').then(() => child.emit('exit', 0));
      return child;
    });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.version).toBe('1.0.0');
    expect(launches[0]?.script).toContain(path.join('versions', '1.0.0', 'daemon.mjs'));
    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');

    const after = await store.readUpgradeRecord();
    expect(after.pendingCommitVersion).toBeNull();
    expect(after.rolledBackRelease).toBeNull();
    expect(after.stagedVersion).toBe('2.0.0');
    expect(after.stagedSha256).toBe(v2.sha256);
  });

  it('keeps pendingCommitVersion and throws without launching A when reconciling split link back to A fails', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'split-reconcile-fail'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    await fs.writeFile(store.paths.currentPointerFile, `${JSON.stringify({ version: '1.0.0' }, null, 2)}\n`, 'utf8');

    const reconcileErr = Object.assign(new Error('EPERM reconciling current link'), { code: 'EPERM' });
    const origRename = fs.rename.bind(fs);
    const origUnlink = fs.unlink.bind(fs);
    const origRmdir = fs.rmdir.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === store.paths.currentLink) throw reconcileErr;
      return origRename(oldPath, newPath);
    });
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (String(target) === store.paths.currentLink) throw reconcileErr;
      return origUnlink(target);
    });
    vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
      if (String(target) === store.paths.currentLink) throw reconcileErr;
      return origRmdir(target);
    });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toBe(reconcileErr);
    expect(spawn).not.toHaveBeenCalled();
    expect((await store.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
  });

  it('counts and rolls back B via real supervisor when JSON is missing and fallback link selects B', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'missing-json-link-b'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    await fs.rm(store.paths.currentPointerFile, { force: true });

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      const parsed = parseSpawnedVersionAndScript(call);
      launches.push(parsed);
      return makeFakeChild(parsed.version === '2.0.0' ? 1 : 0);
    });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
    expect(launches.map((l) => l.version)).toEqual(['2.0.0', '2.0.0', '1.0.0']);
    expect(launches[0]?.script).toContain(path.join('versions', '2.0.0', 'daemon.mjs'));
    expect(launches[1]?.script).toContain(path.join('versions', '2.0.0', 'daemon.mjs'));
    expect(launches[2]?.script).toContain(path.join('versions', '1.0.0', 'daemon.mjs'));

    const after = await store.readUpgradeRecord();
    expect(after.activeVersion).toBe('1.0.0');
    expect(after.pendingCommitVersion).toBeNull();
    expect(after.stagedVersion).toBeNull();
    expect(after.rolledBackRelease).toEqual({ version: '2.0.0', sha256: v2.sha256 });
    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
    expect(await store.readActiveVersion()).toBe('1.0.0');
  });

  it('continues rollback when a real rollback at limit was interrupted between link A and JSON B', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'interrupted-rollback'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    const rec = await store.readUpgradeRecord();
    await store.writeUpgradeRecord({ ...rec, applyAttempts: 2 });
    const v1Dir = path.join(store.paths.versionsDir, '1.0.0');
    const tmpLink = `${store.paths.currentLink}.test-swap`;
    await fs.symlink(v1Dir, tmpLink, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await fs.rename(tmpLink, store.paths.currentLink);
    } catch {
      await fs.unlink(store.paths.currentLink).catch(() => fs.rmdir(store.paths.currentLink));
      await fs.rename(tmpLink, store.paths.currentLink);
    }

    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
    expect(await store.readActiveVersion()).toBe('2.0.0');

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      return makeFakeChild(0);
    });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
    expect(launches.map((l) => l.version)).toEqual(['1.0.0']);
    const after = await store.readUpgradeRecord();
    expect(after.activeVersion).toBe('1.0.0');
    expect(after.pendingCommitVersion).toBeNull();
    expect(after.rolledBackRelease).toEqual({ version: '2.0.0', sha256: v2.sha256 });
  });

  it('throws REMOTE_DAEMON_STARTUP_ROLLBACK_UNAVAILABLE on first install when pending B reaches attempt limit with no previous version', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'first-install-limit'));
    await stageRelease(tmpRoot, store, '1.0.0', '0.0.0');
    await store.activateStagedVersion('0.0.0');
    const rec = await store.readUpgradeRecord();
    await store.writeUpgradeRecord({ ...rec, previousVersion: null, applyAttempts: 2 });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toThrow(
      'REMOTE_DAEMON_STARTUP_ROLLBACK_UNAVAILABLE',
    );
    expect(spawn).not.toHaveBeenCalled();

    await expect(runCli(['start', '--synthetic', '--root', store.paths.root, '--version', '1.0.0'])).rejects.toThrow(
      'REMOTE_DAEMON_STARTUP_ROLLBACK_UNAVAILABLE',
    );
  });

  it('keeps pendingCommitVersion and throws when split JSON points to a missing A version directory', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'split-missing-a-dir'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    await fs.writeFile(store.paths.currentPointerFile, `${JSON.stringify({ version: '1.0.0' }, null, 2)}\n`, 'utf8');
    await fs.rm(path.join(store.paths.versionsDir, '1.0.0'), { recursive: true, force: true });

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toThrow(
      'REMOTE_DAEMON_ACTIVE_VERSION_MISSING',
    );
    expect(spawn).not.toHaveBeenCalled();
    expect((await store.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
  });

  it('rejects unmanaged start of A when disk pointers still select pending B, and aligns check-rollback on dual A', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'unmanaged-mismatch'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');

    await expect(runCli(['start', '--synthetic', '--root', store.paths.root, '--version', '1.0.0'])).rejects.toThrow(
      'REMOTE_DAEMON_PENDING_ACTIVATION_VERSION_MISMATCH',
    );
    const afterMismatch = await store.readUpgradeRecord();
    expect(afterMismatch.pendingCommitVersion).toBe('2.0.0');
    expect(afterMismatch.applyAttempts).toBe(0);

    const dualAStore = new VersionedDaemonStore(path.join(tmpRoot, 'check-rollback-dual-a'));
    await seedInstalledVersion(tmpRoot, dualAStore, '1.0.0');
    await stageRelease(tmpRoot, dualAStore, '2.0.0', '1.0.0');
    const recA = await dualAStore.readUpgradeRecord();
    await dualAStore.writeUpgradeRecord({
      ...recA,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      pendingCommitVersion: '2.0.0',
      applyAttempts: 0,
    });
    const outChunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      outChunks.push(String(chunk));
      return true;
    });
    expect(await runCli(['check-rollback', '--root', dualAStore.paths.root, '--max-attempts', '2'])).toBe(0);
    expect(JSON.parse(outChunks.join(''))).toEqual({ rolledBack: false, restoredVersion: null });
    expect((await dualAStore.readUpgradeRecord()).applyAttempts).toBe(0);
  });

  it('refuses launch without mutating state on single JSON EBUSY or EINVAL in split link=A/JSON=B, then rolls back on recovery', async () => {
    for (const code of ['EBUSY', 'EINVAL'] as const) {
      const store = new VersionedDaemonStore(path.join(tmpRoot, `split-json-${code.toLowerCase()}`));
      await seedInstalledVersion(tmpRoot, store, '1.0.0');
      const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
      await store.activateStagedVersion('1.0.0');
      const rec = await store.readUpgradeRecord();
      await store.writeUpgradeRecord({
        ...rec,
        activeVersion: '2.0.0',
        previousVersion: '1.0.0',
        stagedVersion: '2.0.0',
        stagedSha256: v2.sha256,
        stagedAt: 1,
        pendingCommitVersion: '2.0.0',
        applyAttempts: 2,
      });

      const tmpLink = `${store.paths.currentLink}.test-swap`;
      await fs.symlink(path.join(store.paths.versionsDir, '1.0.0'), tmpLink, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        await fs.rename(tmpLink, store.paths.currentLink);
      } catch {
        await fs.unlink(store.paths.currentLink).catch(() => fs.rmdir(store.paths.currentLink));
        await fs.rename(tmpLink, store.paths.currentLink);
      }

      const realReadFile = fs.readFile.bind(fs);
      let injected = 0;
      const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(((file: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
        if (String(file) === store.paths.currentPointerFile && injected === 0) {
          injected += 1;
          return Promise.reject(Object.assign(new Error(`synthetic ${code}`), { code }));
        }
        return (realReadFile as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
      }) as typeof fs.readFile);

      spawn.mockClear();
      await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toThrow(
        'REMOTE_DAEMON_POINTER_READ_FAILED',
      );
      readSpy.mockRestore();

      expect(injected).toBe(1);
      expect(spawn).not.toHaveBeenCalled();
      expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
      expect(JSON.parse(await fs.readFile(store.paths.currentPointerFile, 'utf8'))).toEqual({ version: '2.0.0' });
      const untouched = await store.readUpgradeRecord();
      expect(untouched.pendingCommitVersion).toBe('2.0.0');
      expect(untouched.stagedVersion).toBe('2.0.0');
      expect(untouched.applyAttempts).toBe(2);
      expect(untouched.rolledBackRelease).toBeNull();

      const launches: Array<{ script: string; version: string | undefined }> = [];
      spawn.mockImplementation((...call) => {
        launches.push(parseSpawnedVersionAndScript(call));
        return makeFakeChild(0);
      });
      await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
      expect(launches.map((l) => l.version)).toEqual(['1.0.0']);
      const recovered = await store.readUpgradeRecord();
      expect(recovered.activeVersion).toBe('1.0.0');
      expect(recovered.pendingCommitVersion).toBeNull();
      expect(recovered.rolledBackRelease).toEqual({ version: '2.0.0', sha256: v2.sha256 });
    }
  });

  it('refuses launch without mutating state when both pointers fail with EBUSY on dual B, then rolls back on recovery', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'both-b-busy'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    const rec = await store.readUpgradeRecord();
    await store.writeUpgradeRecord({
      ...rec,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      stagedVersion: '2.0.0',
      stagedSha256: v2.sha256,
      stagedAt: 1,
      pendingCommitVersion: '2.0.0',
      applyAttempts: 2,
    });

    const realReadFile = fs.readFile.bind(fs);
    const realReadlink = fs.readlink.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(((file: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      if (String(file) === store.paths.currentPointerFile) {
        return Promise.reject(Object.assign(new Error('synthetic busy'), { code: 'EBUSY' }));
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fs.readFile);
    const linkSpy = vi.spyOn(fs, 'readlink').mockImplementation(((file: Parameters<typeof fs.readlink>[0], ...rest: unknown[]) => {
      if (String(file) === store.paths.currentLink) {
        return Promise.reject(Object.assign(new Error('synthetic busy'), { code: 'EBUSY' }));
      }
      return (realReadlink as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fs.readlink);

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toThrow(
      'REMOTE_DAEMON_POINTER_READ_FAILED',
    );
    readSpy.mockRestore();
    linkSpy.mockRestore();

    expect(spawn).not.toHaveBeenCalled();
    expect(await readCurrentLinkVersion(store)).toBe('2.0.0');
    expect(JSON.parse(await fs.readFile(store.paths.currentPointerFile, 'utf8'))).toEqual({ version: '2.0.0' });
    const untouched = await store.readUpgradeRecord();
    expect(untouched.pendingCommitVersion).toBe('2.0.0');
    expect(untouched.stagedVersion).toBe('2.0.0');
    expect(untouched.applyAttempts).toBe(2);
    expect(untouched.rolledBackRelease).toBeNull();

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      return makeFakeChild(0);
    });
    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
    expect(launches.map((l) => l.version)).toEqual(['1.0.0']);
    const recovered = await store.readUpgradeRecord();
    expect(recovered.activeVersion).toBe('1.0.0');
    expect(recovered.pendingCommitVersion).toBeNull();
    expect(recovered.rolledBackRelease).toEqual({ version: '2.0.0', sha256: v2.sha256 });
  });

  it('refuses launch on readlink EIO for reverse split JSON=A/link=B, then reconciles link and launches A on recovery', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'reverse-split-eio'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
    await store.activateStagedVersion('1.0.0');
    await fs.writeFile(store.paths.currentPointerFile, `${JSON.stringify({ version: '1.0.0' }, null, 2)}\n`, 'utf8');
    const rec = await store.readUpgradeRecord();
    await store.writeUpgradeRecord({
      ...rec,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      stagedVersion: '2.0.0',
      stagedSha256: v2.sha256,
      stagedAt: 1,
      pendingCommitVersion: '2.0.0',
      applyAttempts: 0,
    });

    const realReadlink = fs.readlink.bind(fs);
    const linkSpy = vi.spyOn(fs, 'readlink').mockImplementation(((file: Parameters<typeof fs.readlink>[0], ...rest: unknown[]) => {
      if (String(file) === store.paths.currentLink) {
        return Promise.reject(Object.assign(new Error('synthetic eio'), { code: 'EIO' }));
      }
      return (realReadlink as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fs.readlink);

    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).rejects.toThrow(
      'REMOTE_DAEMON_POINTER_READ_FAILED',
    );
    linkSpy.mockRestore();

    expect(spawn).not.toHaveBeenCalled();
    expect(await readCurrentLinkVersion(store)).toBe('2.0.0');
    expect(JSON.parse(await fs.readFile(store.paths.currentPointerFile, 'utf8'))).toEqual({ version: '1.0.0' });
    const untouched = await store.readUpgradeRecord();
    expect(untouched.pendingCommitVersion).toBe('2.0.0');
    expect(untouched.stagedVersion).toBe('2.0.0');
    expect(untouched.applyAttempts).toBe(0);

    const launches: Array<{ script: string; version: string | undefined }> = [];
    spawn.mockImplementation((...call) => {
      launches.push(parseSpawnedVersionAndScript(call));
      return makeFakeChild(0);
    });
    await expect(superviseDaemon({ rootDir: store.paths.root, synthetic: true })).resolves.toBe(0);
    expect(launches.map((l) => l.version)).toEqual(['1.0.0']);
    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
    const after = await store.readUpgradeRecord();
    expect(after.pendingCommitVersion).toBe('2.0.0');
    expect(after.applyAttempts).toBe(0);
    expect(after.rolledBackRelease).toBeNull();
  });

  it('preserves pending record when no selectable version exists and keeps missing/corrupt JSON or JSON=B with link EIO working', async () => {
    const emptyStore = new VersionedDaemonStore(path.join(tmpRoot, 'no-selectable-version'));
    await seedInstalledVersion(tmpRoot, emptyStore, '1.0.0');
    const v2Empty = await stageRelease(tmpRoot, emptyStore, '2.0.0', '1.0.0');
    await emptyStore.activateStagedVersion('1.0.0');
    const emptyRec = await emptyStore.readUpgradeRecord();
    await emptyStore.writeUpgradeRecord({
      ...emptyRec,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      stagedVersion: '2.0.0',
      stagedSha256: v2Empty.sha256,
      stagedAt: 1,
      pendingCommitVersion: '2.0.0',
      applyAttempts: 2,
    });
    await fs.rm(emptyStore.paths.currentPointerFile, { force: true });
    await fs.unlink(emptyStore.paths.currentLink).catch(() => fs.rmdir(emptyStore.paths.currentLink));

    const emptyDecision = await emptyStore.prepareStartupLaunch({ maxAttempts: 2 });
    expect(emptyDecision).toEqual({
      rolledBack: false,
      restoredVersion: null,
      activeVersion: null,
      rollbackUnavailable: false,
    });
    const afterEmpty = await emptyStore.readUpgradeRecord();
    expect(afterEmpty.pendingCommitVersion).toBe('2.0.0');
    expect(afterEmpty.stagedVersion).toBe('2.0.0');
    expect(afterEmpty.applyAttempts).toBe(2);

    const onlyLaunching = await emptyStore.prepareStartupLaunch({ maxAttempts: 2, launchingVersion: '1.0.0' });
    expect(onlyLaunching.activeVersion).toBe('1.0.0');
    expect((await emptyStore.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');

    for (const badJson of [null, 'null', '[]', '{not-json']) {
      const tag = badJson === null ? 'missing' : badJson === 'null' ? 'null' : badJson === '[]' ? 'array' : 'syntax';
      const fallbackStore = new VersionedDaemonStore(path.join(tmpRoot, `bad-json-${tag}`));
      await seedInstalledVersion(tmpRoot, fallbackStore, '1.0.0');
      const v2Fallback = await stageRelease(tmpRoot, fallbackStore, '2.0.0', '1.0.0');
      await fallbackStore.activateStagedVersion('1.0.0');
      const recF = await fallbackStore.readUpgradeRecord();
      await fallbackStore.writeUpgradeRecord({
        ...recF,
        activeVersion: '2.0.0',
        previousVersion: '1.0.0',
        stagedVersion: '2.0.0',
        stagedSha256: v2Fallback.sha256,
        stagedAt: 1,
        pendingCommitVersion: '2.0.0',
        applyAttempts: 1,
      });
      if (badJson === null) {
        await fs.rm(fallbackStore.paths.currentPointerFile, { force: true });
      } else {
        await fs.writeFile(fallbackStore.paths.currentPointerFile, badJson, 'utf8');
      }
      const counted = await fallbackStore.prepareStartupLaunch({ maxAttempts: 2 });
      expect(counted).toEqual({
        rolledBack: false,
        restoredVersion: null,
        activeVersion: '2.0.0',
        rollbackUnavailable: false,
      });
      expect((await fallbackStore.readUpgradeRecord()).applyAttempts).toBe(2);

      const rolled = await fallbackStore.prepareStartupLaunch({ maxAttempts: 2 });
      expect(rolled).toEqual({
        rolledBack: true,
        restoredVersion: '1.0.0',
        activeVersion: '1.0.0',
        rollbackUnavailable: false,
      });
      expect((await fallbackStore.readUpgradeRecord()).rolledBackRelease).toEqual({
        version: '2.0.0',
        sha256: v2Fallback.sha256,
      });
    }

    const jsonBStore = new VersionedDaemonStore(path.join(tmpRoot, 'json-b-link-eio'));
    await seedInstalledVersion(tmpRoot, jsonBStore, '1.0.0');
    const v2JsonB = await stageRelease(tmpRoot, jsonBStore, '2.0.0', '1.0.0');
    await jsonBStore.activateStagedVersion('1.0.0');
    const recB = await jsonBStore.readUpgradeRecord();
    await jsonBStore.writeUpgradeRecord({
      ...recB,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      stagedVersion: '2.0.0',
      stagedSha256: v2JsonB.sha256,
      stagedAt: 1,
      pendingCommitVersion: '2.0.0',
      applyAttempts: 1,
    });
    const realReadlink = fs.readlink.bind(fs);
    const linkSpy = vi.spyOn(fs, 'readlink').mockImplementation(((file: Parameters<typeof fs.readlink>[0], ...rest: unknown[]) => {
      if (String(file) === jsonBStore.paths.currentLink) {
        return Promise.reject(Object.assign(new Error('synthetic eio'), { code: 'EIO' }));
      }
      return (realReadlink as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fs.readlink);
    try {
      const counted = await jsonBStore.prepareStartupLaunch({ maxAttempts: 2 });
      expect(counted.activeVersion).toBe('2.0.0');
      expect((await jsonBStore.readUpgradeRecord()).applyAttempts).toBe(2);
    } finally {
      linkSpy.mockRestore();
    }

    const missingDirStore = new VersionedDaemonStore(path.join(tmpRoot, 'dual-a-missing-dir'));
    await seedInstalledVersion(tmpRoot, missingDirStore, '1.0.0');
    const v2Missing = await stageRelease(tmpRoot, missingDirStore, '2.0.0', '1.0.0');
    const recM = await missingDirStore.readUpgradeRecord();
    await missingDirStore.writeUpgradeRecord({
      ...recM,
      activeVersion: '2.0.0',
      previousVersion: '1.0.0',
      stagedVersion: '2.0.0',
      stagedSha256: v2Missing.sha256,
      stagedAt: 1,
      pendingCommitVersion: '2.0.0',
      applyAttempts: 2,
    });
    await fs.rm(path.join(missingDirStore.paths.versionsDir, '1.0.0'), { recursive: true, force: true });
    const noDisarm = await missingDirStore.prepareStartupLaunch({ maxAttempts: 2 });
    expect(noDisarm.activeVersion).toBe('1.0.0');
    expect((await missingDirStore.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
  });

  it('does not pre-clear pending, staged, or applyAttempts at limit when only JSON=A or only link=A exists', async () => {
    for (const mode of ['only-json-a', 'only-link-a'] as const) {
      const store = new VersionedDaemonStore(path.join(tmpRoot, `single-pointer-${mode}`));
      await seedInstalledVersion(tmpRoot, store, '1.0.0');
      const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');
      const rec = await store.readUpgradeRecord();
      await store.writeUpgradeRecord({
        ...rec,
        activeVersion: '2.0.0',
        previousVersion: '1.0.0',
        stagedVersion: '2.0.0',
        stagedSha256: v2.sha256,
        stagedAt: 1,
        pendingCommitVersion: '2.0.0',
        applyAttempts: 2,
      });
      if (mode === 'only-json-a') {
        await fs.unlink(store.paths.currentLink).catch(() => fs.rmdir(store.paths.currentLink));
      } else {
        await fs.rm(store.paths.currentPointerFile, { force: true });
      }

      const decision = await store.prepareStartupLaunch({ maxAttempts: 2 });
      expect(decision).toEqual({
        rolledBack: false,
        restoredVersion: null,
        activeVersion: '1.0.0',
        rollbackUnavailable: false,
      });
      const after = await store.readUpgradeRecord();
      expect(after.pendingCommitVersion).toBe('2.0.0');
      expect(after.stagedVersion).toBe('2.0.0');
      expect(after.stagedSha256).toBe(v2.sha256);
      expect(after.stagedAt).toBe(1);
      expect(after.applyAttempts).toBe(2);
      expect(after.rolledBackRelease).toBeNull();
    }
  });
});
