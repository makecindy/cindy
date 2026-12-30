import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeDirectorySha256,
  VersionedDaemonStore,
} from '../upgrade/versionedStore.js';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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

async function findTmpEntries(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir);
    return entries.filter((name) => name.endsWith('.tmp'));
  } catch {
    return [];
  }
}

async function assertThreeCrashRollback(
  store: VersionedDaemonStore,
  expectedFallback: string,
  expectedRolledBackVersion: string,
  expectedSha256: string,
): Promise<void> {
  expect(await store.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
    rolledBack: false,
    restoredVersion: null,
  });
  expect(await store.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
    rolledBack: false,
    restoredVersion: null,
  });
  expect(await store.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
    rolledBack: true,
    restoredVersion: expectedFallback,
  });
  expect(await store.readActiveVersion()).toBe(expectedFallback);
  expect(await readCurrentLinkVersion(store)).toBe(expectedFallback);
  const record = await store.readUpgradeRecord();
  expect(record.activeVersion).toBe(expectedFallback);
  expect(record.pendingCommitVersion).toBeNull();
  expect(record.rolledBackRelease).toEqual({
    version: expectedRolledBackVersion,
    sha256: expectedSha256,
  });
}

describe('VersionedDaemonStore activation write ordering and failure rollback', () => {
  let tmpRoot = '';

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-upgrade-903-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('writes upgrade-state.json before switching current link and current pointer', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-order'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');

    const renameTargets: string[] = [];
    const origRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      renameTargets.push(String(newPath));
      return origRename(oldPath, newPath);
    });

    await store.activateStagedVersion('1.0.0');

    const stateIdx = renameTargets.indexOf(store.paths.upgradeStateFile);
    const linkIdx = renameTargets.indexOf(store.paths.currentLink);
    const pointerIdx = renameTargets.indexOf(store.paths.currentPointerFile);
    expect(stateIdx).toBeGreaterThanOrEqual(0);
    expect(linkIdx).toBeGreaterThan(stateIdx);
    expect(pointerIdx).toBeGreaterThan(linkIdx);
    expect(await store.readActiveVersion()).toBe('2.0.0');
    expect(await readCurrentLinkVersion(store)).toBe('2.0.0');
    const committed = await store.commitRunningVersion('2.0.0');
    expect(committed.activeVersion).toBe('2.0.0');
    expect(committed.pendingCommitVersion).toBeNull();
    expect(committed.stagedVersion).toBeNull();
  });

  it('leaves current pointers untouched and removes tmp file when upgrade-state write fails', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-state-fail'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');

    const stateWriteError = Object.assign(new Error('ENOSPC writing upgrade-state'), { code: 'ENOSPC' });
    const origRename = fs.rename.bind(fs);
    let failOnce = true;
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (failOnce && String(newPath) === store.paths.upgradeStateFile) {
        failOnce = false;
        throw stateWriteError;
      }
      return origRename(oldPath, newPath);
    });

    await expect(store.activateStagedVersion('1.0.0')).rejects.toBe(stateWriteError);

    expect(await store.readActiveVersion()).toBe('1.0.0');
    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
    const record = await store.readUpgradeRecord();
    expect(record.activeVersion).toBe('1.0.0');
    expect(record.pendingCommitVersion).toBeNull();
    expect(record.stagedVersion).toBe('2.0.0');
    expect(await findTmpEntries(store.paths.stateDir)).toEqual([]);

    const retried = await store.activateStagedVersion('1.0.0');
    expect(retried.activatedVersion).toBe('2.0.0');
    expect(await store.readActiveVersion()).toBe('2.0.0');
    expect((await store.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
  });

  it('reconciles currentLink back to 1.0.0 without blacklisting 2.0.0 if killed right after currentLink swap while currentPointerFile still selects 1.0.0', async () => {
    const daemonRoot = path.join(tmpRoot, 'daemon-kill-after-link');
    const store = new VersionedDaemonStore(daemonRoot);
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');

    const reachedLink = createDeferred();
    const releaseLink = createDeferred();
    const origRename = fs.rename.bind(fs);
    let paused = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const result = await origRename(oldPath, newPath);
      if (!paused && String(newPath) === store.paths.currentLink) {
        paused = true;
        reachedLink.resolve();
        await releaseLink.promise;
        throw new Error('SIMULATED_KILL_AFTER_LINK');
      }
      return result;
    });

    const actPromise = store.activateStagedVersion('1.0.0');
    try {
      await reachedLink.promise;
      const restarted = new VersionedDaemonStore(daemonRoot);
      expect(await readCurrentLinkVersion(restarted)).toBe('2.0.0');
      expect(await restarted.readActiveVersion()).toBe('1.0.0');
      expect((await restarted.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
      expect(await restarted.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
        rolledBack: false,
        restoredVersion: null,
      });
      expect(await readCurrentLinkVersion(restarted)).toBe('1.0.0');
      expect(await restarted.readActiveVersion()).toBe('1.0.0');
      const afterEval = await restarted.readUpgradeRecord();
      expect(afterEval.applyAttempts).toBe(0);
      expect(afterEval.rolledBackRelease).toBeNull();
      expect(afterEval.stagedVersion).toBe('2.0.0');
      expect(afterEval.stagedSha256).toBe(v2.sha256);
      const committed = await restarted.commitRunningVersion('1.0.0');
      expect(committed.pendingCommitVersion).toBeNull();
      expect(committed.stagedVersion).toBe('2.0.0');
      expect(committed.stagedSha256).toBe(v2.sha256);
    } finally {
      releaseLink.resolve();
      await actPromise.catch(() => {});
    }
  });

  it('rolls back after 3 crashes via existing startup logic if killed right after currentPointerFile write', async () => {
    const daemonRoot = path.join(tmpRoot, 'daemon-kill-after-pointer');
    const store = new VersionedDaemonStore(daemonRoot);
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');

    const reachedPointer = createDeferred();
    const releasePointer = createDeferred();
    const origRename = fs.rename.bind(fs);
    let paused = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const result = await origRename(oldPath, newPath);
      if (!paused && String(newPath) === store.paths.currentPointerFile) {
        paused = true;
        reachedPointer.resolve();
        await releasePointer.promise;
        throw new Error('SIMULATED_KILL_AFTER_POINTER');
      }
      return result;
    });

    const actPromise = store.activateStagedVersion('1.0.0');
    try {
      await reachedPointer.promise;
      const restarted = new VersionedDaemonStore(daemonRoot);
      expect(await restarted.readActiveVersion()).toBe('2.0.0');
      expect(await readCurrentLinkVersion(restarted)).toBe('2.0.0');
      expect((await restarted.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
      await assertThreeCrashRollback(restarted, '1.0.0', '2.0.0', v2.sha256);
    } finally {
      releasePointer.resolve();
      await actPromise.catch(() => {});
    }
  });

  it('lets existing startup keep running healthy 1.0.0 if killed right after upgrade-state write', async () => {
    const daemonRoot = path.join(tmpRoot, 'daemon-kill-after-state');
    const store = new VersionedDaemonStore(daemonRoot);
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');

    const reachedState = createDeferred();
    const releaseState = createDeferred();
    const origRename = fs.rename.bind(fs);
    let paused = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const result = await origRename(oldPath, newPath);
      if (!paused && String(newPath) === store.paths.upgradeStateFile) {
        paused = true;
        reachedState.resolve();
        await releaseState.promise;
        throw new Error('SIMULATED_KILL_AFTER_STATE');
      }
      return result;
    });

    const actPromise = store.activateStagedVersion('1.0.0');
    try {
      await reachedState.promise;
      const restarted = new VersionedDaemonStore(daemonRoot);
      expect(await restarted.readActiveVersion()).toBe('1.0.0');
      expect(await readCurrentLinkVersion(restarted)).toBe('1.0.0');
      expect(await restarted.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
        rolledBack: false,
        restoredVersion: null,
      });
      const committed = await restarted.commitRunningVersion('1.0.0');
      expect(committed.activeVersion).toBe('1.0.0');
      expect(committed.pendingCommitVersion).toBeNull();
      expect(committed.stagedVersion).toBe('2.0.0');
    } finally {
      releaseState.resolve();
      await actPromise.catch(() => {});
    }
  });

  it('restores currentLink first and clears pendingCommitVersion when currentPointerFile write fails', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-pointer-fail-restore-ok'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');

    const pointerErr = Object.assign(new Error('EIO writing current-version'), { code: 'EIO' });
    const origRename = fs.rename.bind(fs);
    const renameOrder: string[] = [];
    let failPointer = true;
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dst = String(newPath);
      renameOrder.push(dst);
      if (failPointer && dst === store.paths.currentPointerFile) {
        failPointer = false;
        throw pointerErr;
      }
      return origRename(oldPath, newPath);
    });

    await expect(store.activateStagedVersion('1.0.0')).rejects.toBe(pointerErr);

    const pointerFailIdx = renameOrder.indexOf(store.paths.currentPointerFile);
    const restoreLinkIdx = renameOrder.indexOf(store.paths.currentLink, pointerFailIdx + 1);
    const restoreStateIdx = renameOrder.indexOf(store.paths.upgradeStateFile, pointerFailIdx + 1);
    expect(restoreLinkIdx).toBeGreaterThan(pointerFailIdx);
    expect(restoreStateIdx).toBeGreaterThan(restoreLinkIdx);

    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
    expect(await store.readActiveVersion()).toBe('1.0.0');
    const record = await store.readUpgradeRecord();
    expect(record.activeVersion).toBe('1.0.0');
    expect(record.pendingCommitVersion).toBeNull();
    expect(record.stagedVersion).toBe('2.0.0');
    expect(await findTmpEntries(store.paths.stateDir)).toEqual([]);
    expect(await findTmpEntries(store.paths.root)).toEqual([]);

    await store.activateStagedVersion('1.0.0');
    expect(await store.readActiveVersion()).toBe('2.0.0');
    expect(await readCurrentLinkVersion(store)).toBe('2.0.0');
  });

  it('preserves pendingCommitVersion when currentPointerFile fails and restoring currentLink also fails', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-pointer-fail-restore-fail'));
    await seedInstalledVersion(tmpRoot, store, '1.0.0');
    const v2 = await stageRelease(tmpRoot, store, '2.0.0', '1.0.0');

    const pointerErr = Object.assign(new Error('EIO writing current-version'), { code: 'EIO' });
    const restoreErr = Object.assign(new Error('EPERM restoring current link'), { code: 'EPERM' });
    const origRename = fs.rename.bind(fs);
    let pointerFailed = false;
    let failLinkRestore = false;
    const origUnlink = fs.unlink.bind(fs);
    const origRmdir = fs.rmdir.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (failLinkRestore && String(target) === store.paths.currentLink) throw restoreErr;
      return origUnlink(target);
    });
    vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
      if (failLinkRestore && String(target) === store.paths.currentLink) throw restoreErr;
      return origRmdir(target);
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dst = String(newPath);
      if (!pointerFailed && dst === store.paths.currentPointerFile) {
        pointerFailed = true;
        failLinkRestore = true;
        throw pointerErr;
      }
      if (failLinkRestore && dst === store.paths.currentLink) {
        throw restoreErr;
      }
      return origRename(oldPath, newPath);
    });

    await expect(store.activateStagedVersion('1.0.0')).rejects.toBe(pointerErr);

    expect(await readCurrentLinkVersion(store)).toBe('2.0.0');
    const record = await store.readUpgradeRecord();
    expect(record.pendingCommitVersion).toBe('2.0.0');
    expect(record.previousVersion).toBe('1.0.0');
    expect(record.applyAttempts).toBe(0);

    failLinkRestore = false;
    expect(await store.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
      rolledBack: false,
      restoredVersion: null,
    });
    expect(await readCurrentLinkVersion(store)).toBe('1.0.0');
    expect(await store.readActiveVersion()).toBe('1.0.0');
    const afterReconcile = await store.readUpgradeRecord();
    expect(afterReconcile.applyAttempts).toBe(0);
    expect(afterReconcile.rolledBackRelease).toBeNull();
    expect(afterReconcile.stagedVersion).toBe('2.0.0');
    expect(afterReconcile.stagedSha256).toBe(v2.sha256);
    const committed = await store.commitRunningVersion('1.0.0');
    expect(committed.pendingCommitVersion).toBeNull();
    expect(committed.stagedVersion).toBe('2.0.0');
    expect(committed.stagedSha256).toBe(v2.sha256);
  });

  it('clears pendingCommitVersion on currentLink failure only when link restore succeeds', async () => {
    const storeOk = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-link-fail-restore-ok'));
    await seedInstalledVersion(tmpRoot, storeOk, '1.0.0');
    await stageRelease(tmpRoot, storeOk, '2.0.0', '1.0.0');

    const linkErrOnce = Object.assign(new Error('EBUSY swapping current'), { code: 'EBUSY' });
    const origRename = fs.rename.bind(fs);
    let remainingFailures = process.platform === 'win32' ? 2 : 1;
    const originalUnlink = fs.unlink.bind(fs);
    const originalRmdir = fs.rmdir.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (remainingFailures > 0 && String(target) === storeOk.paths.currentLink) throw linkErrOnce;
      return originalUnlink(target);
    });
    const rmdirSpy = vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
      if (remainingFailures > 0 && String(target) === storeOk.paths.currentLink) throw linkErrOnce;
      return originalRmdir(target);
    });
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (remainingFailures > 0 && String(newPath) === storeOk.paths.currentLink) {
        remainingFailures -= 1;
        throw linkErrOnce;
      }
      return origRename(oldPath, newPath);
    });

    await expect(storeOk.activateStagedVersion('1.0.0')).rejects.toBe(linkErrOnce);
    expect(await readCurrentLinkVersion(storeOk)).toBe('1.0.0');
    expect((await storeOk.readUpgradeRecord()).pendingCommitVersion).toBeNull();
    renameSpy.mockRestore();
    unlinkSpy.mockRestore();
    rmdirSpy.mockRestore();

    const storeFail = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-link-fail-restore-fail'));
    await seedInstalledVersion(tmpRoot, storeFail, '1.0.0');
    await stageRelease(tmpRoot, storeFail, '2.0.0', '1.0.0');

    const linkErrPerm = Object.assign(new Error('EPERM swapping current'), { code: 'EPERM' });
    const permSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === storeFail.paths.currentLink) {
        throw linkErrPerm;
      }
      return origRename(oldPath, newPath);
    });

    await expect(storeFail.activateStagedVersion('1.0.0')).rejects.toBe(linkErrPerm);
    expect((await storeFail.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
    permSpy.mockRestore();

    expect(await storeFail.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
      rolledBack: false,
      restoredVersion: null,
    });
    const committed = await storeFail.commitRunningVersion('1.0.0');
    expect(committed.pendingCommitVersion).toBeNull();
    expect(committed.stagedVersion).toBe('2.0.0');
  });

  it('handles first-install interruptions and link-removal restore outcomes safely', async () => {
    const firstRootA = path.join(tmpRoot, 'daemon-first-kill-after-state');
    const storeA = new VersionedDaemonStore(firstRootA);
    await stageRelease(tmpRoot, storeA, '1.0.0', '0.0.0');

    const reachedState = createDeferred();
    const releaseState = createDeferred();
    const origRename = fs.rename.bind(fs);
    let pausedA = false;
    const spyA = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const res = await origRename(oldPath, newPath);
      if (!pausedA && String(newPath) === storeA.paths.upgradeStateFile) {
        pausedA = true;
        reachedState.resolve();
        await releaseState.promise;
        throw new Error('SIMULATED_FIRST_KILL_AFTER_STATE');
      }
      return res;
    });

    const actA = storeA.activateStagedVersion('0.0.0');
    try {
      await reachedState.promise;
      const restartedA = new VersionedDaemonStore(firstRootA);
      expect(await restartedA.readActiveVersion()).toBeNull();
      expect(await readCurrentLinkVersion(restartedA)).toBeNull();
      expect(await restartedA.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
        rolledBack: false,
        restoredVersion: null,
      });
      expect(await restartedA.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
        rolledBack: false,
        restoredVersion: null,
      });
      expect(await restartedA.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
        rolledBack: false,
        restoredVersion: null,
      });
      expect((await restartedA.readUpgradeRecord()).rolledBackRelease).toBeNull();
    } finally {
      releaseState.resolve();
      await actA.catch(() => {});
      spyA.mockRestore();
    }

    await storeA.activateStagedVersion('0.0.0');
    expect(await storeA.readActiveVersion()).toBe('1.0.0');
    expect((await storeA.commitRunningVersion('1.0.0')).pendingCommitVersion).toBeNull();

    const firstRootB = path.join(tmpRoot, 'daemon-first-kill-after-link');
    const storeB = new VersionedDaemonStore(firstRootB);
    await stageRelease(tmpRoot, storeB, '1.0.0', '0.0.0');

    const reachedLink = createDeferred();
    const releaseLink = createDeferred();
    let pausedB = false;
    const spyB = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const res = await origRename(oldPath, newPath);
      if (!pausedB && String(newPath) === storeB.paths.currentLink) {
        pausedB = true;
        reachedLink.resolve();
        await releaseLink.promise;
        throw new Error('SIMULATED_FIRST_KILL_AFTER_LINK');
      }
      return res;
    });

    const actB = storeB.activateStagedVersion('0.0.0');
    try {
      await reachedLink.promise;
      const restartedB = new VersionedDaemonStore(firstRootB);
      expect(await readCurrentLinkVersion(restartedB)).toBe('1.0.0');
      expect(await restartedB.readActiveVersion()).toBe('1.0.0');
      expect(await restartedB.evaluateStartupRollback({ maxAttempts: 2 })).toEqual({
        rolledBack: false,
        restoredVersion: null,
      });
      const committedB = await restartedB.commitRunningVersion('1.0.0');
      expect(committedB.activeVersion).toBe('1.0.0');
      expect(committedB.pendingCommitVersion).toBeNull();
      expect(committedB.stagedVersion).toBeNull();
    } finally {
      releaseLink.resolve();
      await actB.catch(() => {});
      spyB.mockRestore();
    }

    const storeC = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-first-pointer-fail-unlink-ok'));
    await stageRelease(tmpRoot, storeC, '1.0.0', '0.0.0');
    const pointerErrC = Object.assign(new Error('EIO first install pointer'), { code: 'EIO' });
    let failPointerC = true;
    const spyC = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (failPointerC && String(newPath) === storeC.paths.currentPointerFile) {
        failPointerC = false;
        throw pointerErrC;
      }
      return origRename(oldPath, newPath);
    });

    await expect(storeC.activateStagedVersion('0.0.0')).rejects.toBe(pointerErrC);
    spyC.mockRestore();
    expect(await readCurrentLinkVersion(storeC)).toBeNull();
    expect(await storeC.readActiveVersion()).toBeNull();
    expect((await storeC.readUpgradeRecord()).pendingCommitVersion).toBeNull();
    await storeC.activateStagedVersion('0.0.0');
    expect(await storeC.readActiveVersion()).toBe('1.0.0');

    const storeD = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-first-pointer-fail-unlink-fail'));
    await stageRelease(tmpRoot, storeD, '1.0.0', '0.0.0');
    const pointerErrD = Object.assign(new Error('EIO first install pointer D'), { code: 'EIO' });
    const unlinkErrD = Object.assign(new Error('EPERM unlink current'), { code: 'EPERM' });
    const origUnlink = fs.unlink.bind(fs);
    const spyRenameD = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === storeD.paths.currentPointerFile) {
        throw pointerErrD;
      }
      return origRename(oldPath, newPath);
    });
    const origRmdirD = fs.rmdir.bind(fs);
    const spyRmdirD = vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
      if (String(target) === storeD.paths.currentLink) throw unlinkErrD;
      return origRmdirD(target);
    });
    const spyUnlinkD = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (String(target) === storeD.paths.currentLink) {
        throw unlinkErrD;
      }
      return origUnlink(target);
    });

    await expect(storeD.activateStagedVersion('0.0.0')).rejects.toBe(pointerErrD);
    spyRenameD.mockRestore();
    spyUnlinkD.mockRestore();
    spyRmdirD.mockRestore();
    expect(await readCurrentLinkVersion(storeD)).toBe('1.0.0');
    expect((await storeD.readUpgradeRecord()).pendingCommitVersion).toBe('1.0.0');
  });

  it('logs one sanitized throttled warning per stage/code when activation rollback fails and always rethrows original error', async () => {
    let clockNow = Date.now() + 600_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clockNow);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const storeLinkFail = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-warn-link-fail'));
    await seedInstalledVersion(tmpRoot, storeLinkFail, '1.0.0');
    await stageRelease(tmpRoot, storeLinkFail, '2.0.0', '1.0.0');

    const secretMarker = 'SECRET_USER_PATH_MARKER';
    const pointerErr = Object.assign(
      new Error(`EIO writing ${storeLinkFail.paths.currentPointerFile} ${secretMarker}`),
      { code: 'EIO' },
    );
    const restoreLinkErr = Object.assign(
      new Error(`EPERM restoring ${storeLinkFail.paths.currentLink} ${secretMarker}`),
      { code: 'EPERM' },
    );
    const origRename = fs.rename.bind(fs);
    const origUnlink = fs.unlink.bind(fs);
    const origRmdir = fs.rmdir.bind(fs);
    let pointerFailed = false;
    let recordRewriteAttempted = false;
    const renameSpy1 = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dst = String(newPath);
      if (!pointerFailed && dst === storeLinkFail.paths.currentPointerFile) {
        pointerFailed = true;
        throw pointerErr;
      }
      if (pointerFailed && dst === storeLinkFail.paths.currentLink) {
        throw restoreLinkErr;
      }
      if (pointerFailed && dst === storeLinkFail.paths.upgradeStateFile) {
        recordRewriteAttempted = true;
      }
      return origRename(oldPath, newPath);
    });
    const unlinkSpy1 = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (pointerFailed && String(target) === storeLinkFail.paths.currentLink) throw restoreLinkErr;
      return origUnlink(target);
    });
    const rmdirSpy1 = vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
      if (pointerFailed && String(target) === storeLinkFail.paths.currentLink) throw restoreLinkErr;
      return origRmdir(target);
    });

    await expect(storeLinkFail.activateStagedVersion('1.0.0')).rejects.toBe(pointerErr);
    renameSpy1.mockRestore();
    unlinkSpy1.mockRestore();
    rmdirSpy1.mockRestore();

    expect(recordRewriteAttempted).toBe(false);
    expect((await storeLinkFail.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      '[cindy-remote-daemon] activation rollback step failed',
      { stage: 'restore_current_link', code: 'EPERM' },
    );
    const dumpedLinkWarn = JSON.stringify(warnSpy.mock.calls);
    expect(dumpedLinkWarn).not.toContain(secretMarker);
    expect(dumpedLinkWarn).not.toContain(tmpRoot);
    expect(dumpedLinkWarn).not.toContain(storeLinkFail.paths.currentLink);
    expect(dumpedLinkWarn).not.toContain('Error:');

    clockNow += 1_000;
    pointerFailed = false;
    const renameSpy1Repeat = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dst = String(newPath);
      if (!pointerFailed && dst === storeLinkFail.paths.currentPointerFile) {
        pointerFailed = true;
        throw pointerErr;
      }
      if (pointerFailed && dst === storeLinkFail.paths.currentLink) throw restoreLinkErr;
      return origRename(oldPath, newPath);
    });
    const unlinkSpy1Repeat = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (pointerFailed && String(target) === storeLinkFail.paths.currentLink) throw restoreLinkErr;
      return origUnlink(target);
    });
    const rmdirSpy1Repeat = vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
      if (pointerFailed && String(target) === storeLinkFail.paths.currentLink) throw restoreLinkErr;
      return origRmdir(target);
    });
    await expect(storeLinkFail.activateStagedVersion('1.0.0')).rejects.toBe(pointerErr);
    renameSpy1Repeat.mockRestore();
    unlinkSpy1Repeat.mockRestore();
    rmdirSpy1Repeat.mockRestore();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const storeRecFail = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-warn-record-fail'));
    await seedInstalledVersion(tmpRoot, storeRecFail, '1.0.0');
    await stageRelease(tmpRoot, storeRecFail, '2.0.0', '1.0.0');
    const pointerErr2 = Object.assign(new Error(`EIO ${secretMarker}`), { code: 'EIO' });
    const recordErr = Object.assign(
      new Error(`ENOSPC writing ${storeRecFail.paths.upgradeStateFile} ${secretMarker}`),
      { code: 'ENOSPC' },
    );
    let pointerFailed2 = false;
    const renameSpy2 = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dst = String(newPath);
      if (!pointerFailed2 && dst === storeRecFail.paths.currentPointerFile) {
        pointerFailed2 = true;
        throw pointerErr2;
      }
      if (pointerFailed2 && dst === storeRecFail.paths.upgradeStateFile) {
        throw recordErr;
      }
      return origRename(oldPath, newPath);
    });

    await expect(storeRecFail.activateStagedVersion('1.0.0')).rejects.toBe(pointerErr2);
    renameSpy2.mockRestore();

    expect(await readCurrentLinkVersion(storeRecFail)).toBe('1.0.0');
    expect((await storeRecFail.readUpgradeRecord()).pendingCommitVersion).toBe('2.0.0');
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenNthCalledWith(
      2,
      '[cindy-remote-daemon] activation rollback step failed',
      { stage: 'restore_upgrade_record', code: 'ENOSPC' },
    );
    const dumpedRecWarn = JSON.stringify(warnSpy.mock.calls[1]);
    expect(dumpedRecWarn).not.toContain(secretMarker);
    expect(dumpedRecWarn).not.toContain(tmpRoot);
    expect(dumpedRecWarn).not.toContain(storeRecFail.paths.upgradeStateFile);

    clockNow += 120_000;
    const unknownCodeErr = Object.assign(new Error(`secret ${secretMarker}`), { code: `C:\\leak\\${secretMarker}` });
    warnSpy.mockImplementationOnce(() => {
      throw new Error('LOGGER_EXPLODED');
    });
    let pointerFailed3 = false;
    const renameSpy3 = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dst = String(newPath);
      if (!pointerFailed3 && dst === storeRecFail.paths.currentPointerFile) {
        pointerFailed3 = true;
        throw pointerErr2;
      }
      if (pointerFailed3 && dst === storeRecFail.paths.upgradeStateFile) {
        throw unknownCodeErr;
      }
      return origRename(oldPath, newPath);
    });

    await expect(storeRecFail.activateStagedVersion('1.0.0')).rejects.toBe(pointerErr2);
    renameSpy3.mockRestore();
    expect(warnSpy).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenNthCalledWith(
      3,
      '[cindy-remote-daemon] activation rollback step failed',
      { stage: 'restore_upgrade_record', code: 'UNKNOWN' },
    );
    expect(JSON.stringify(warnSpy.mock.calls[2])).not.toContain(secretMarker);
  });
});
