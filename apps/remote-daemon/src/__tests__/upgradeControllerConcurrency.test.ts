import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteDaemonUpgradeController } from '../upgrade/upgradeController.js';
import {
  computeDirectorySha256,
  VersionedDaemonStore,
  type PersistedUpgradeRecord,
} from '../upgrade/versionedStore.js';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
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

async function assertThreeCrashRollback(
  store: VersionedDaemonStore,
  expectedFallback: string,
  expectedRolledBackVersion: string,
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
  const afterRollback = await store.readUpgradeRecord();
  expect(afterRollback.rolledBackRelease?.version).toBe(expectedRolledBackVersion);
}

describe('RemoteDaemonUpgradeController concurrency and restart recovery', () => {
  let tmpRoot = '';

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-upgrade-812-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('preserves pendingCommitVersion and rolls back after 3 crashes when tryApplyIfIdle interleaves after stageUpgrade starts', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-stage-first'));
    await seedInstalledVersion(tmpRoot, store, '0.1.0');
    const v2 = await createReleasePayload(tmpRoot, '0.2.0');
    const v3 = await createReleasePayload(tmpRoot, '0.3.0');

    let busy = true;
    const restarts: string[] = [];
    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      pollIntervalMs: 60_000,
      probes: { hasActiveRemoteDesktop: () => busy },
      requestRestart: (version) => {
        restarts.push(version);
      },
    });
    await controller.init();

    await controller.stageUpgrade({ version: '0.2.0', sourceDir: v2.dir, sha256: v2.sha256 });
    busy = false;

    const stagePaused = createDeferred();
    const releaseStage = createDeferred();
    let inStagePause = false;
    let activateEnteredDuringStage = false;

    const origWrite = store.writeUpgradeRecord.bind(store);
    vi.spyOn(store, 'writeUpgradeRecord').mockImplementation(async (record: PersistedUpgradeRecord) => {
      if (record.stagedVersion === '0.3.0' && record.pendingCommitVersion === null && !inStagePause) {
        inStagePause = true;
        stagePaused.resolve();
        await releaseStage.promise;
        inStagePause = false;
      }
      return origWrite(record);
    });

    const origActivate = store.activateStagedVersion.bind(store);
    vi.spyOn(store, 'activateStagedVersion').mockImplementation(async (runningVersion, canActivate) => {
      if (inStagePause) activateEnteredDuringStage = true;
      return origActivate(runningVersion, canActivate);
    });

    const stagePromise = controller.stageUpgrade({
      version: '0.3.0',
      sourceDir: v3.dir,
      sha256: v3.sha256,
    });
    await stagePaused.promise;

    const applyPromise = controller.tryApplyIfIdle();
    await flushMicrotasks();

    if (activateEnteredDuringStage) {
      await applyPromise;
      releaseStage.resolve();
      await stagePromise;
    } else {
      releaseStage.resolve();
      await Promise.all([stagePromise, applyPromise]);
    }

    controller.dispose();

    expect(restarts).toHaveLength(1);
    const activatedVersion = restarts[0];
    const record = await store.readUpgradeRecord();
    expect(record.activeVersion).toBe(activatedVersion);
    expect(record.pendingCommitVersion).toBe(activatedVersion);
    expect(record.previousVersion).toBe('0.1.0');
    expect(await store.readActiveVersion()).toBe(activatedVersion);

    await assertThreeCrashRollback(store, '0.1.0', activatedVersion);
  });

  it('serializes stageUpgrade behind an in-flight tryApplyIfIdle and preserves rollback state', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-apply-first-ok'));
    await seedInstalledVersion(tmpRoot, store, '0.1.0');
    const v2 = await createReleasePayload(tmpRoot, '0.2.0');
    const v3 = await createReleasePayload(tmpRoot, '0.3.0');

    let busy = true;
    const restarts: string[] = [];
    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      pollIntervalMs: 60_000,
      probes: { hasActiveRemoteDesktop: () => busy },
      requestRestart: (version) => {
        restarts.push(version);
      },
    });
    await controller.init();

    await controller.stageUpgrade({ version: '0.2.0', sourceDir: v2.dir, sha256: v2.sha256 });
    busy = false;

    const applyPaused = createDeferred();
    const releaseApply = createDeferred();
    let pausedOnce = false;

    const origWrite = store.writeUpgradeRecord.bind(store);
    vi.spyOn(store, 'writeUpgradeRecord').mockImplementation(async (record: PersistedUpgradeRecord) => {
      if (record.pendingCommitVersion === '0.2.0' && !pausedOnce) {
        pausedOnce = true;
        applyPaused.resolve();
        await releaseApply.promise;
      }
      return origWrite(record);
    });

    const applyPromise = controller.tryApplyIfIdle();
    await applyPaused.promise;

    let stageSettledEarly = false;
    const stagePromise = controller
      .stageUpgrade({ version: '0.3.0', sourceDir: v3.dir, sha256: v3.sha256 })
      .then((snap) => {
        stageSettledEarly = true;
        return snap;
      });
    await flushMicrotasks();

    const settledWhileApplying = stageSettledEarly;
    releaseApply.resolve();

    const [applyResult, stageSnap] = await Promise.all([applyPromise, stagePromise]);
    controller.dispose();

    expect(settledWhileApplying).toBe(false);
    expect(applyResult).toEqual({ applied: true, reasons: [] });
    expect(stageSnap.status).toBe('applying');
    expect(restarts).toEqual(['0.2.0']);

    const record = await store.readUpgradeRecord();
    expect(record.activeVersion).toBe('0.2.0');
    expect(record.pendingCommitVersion).toBe('0.2.0');
    expect(record.previousVersion).toBe('0.1.0');

    await assertThreeCrashRollback(store, '0.1.0', '0.2.0');
  });

  it('runs a queued stageUpgrade after an in-flight tryApplyIfIdle fails without stalling the queue', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-apply-first-fail'));
    await seedInstalledVersion(tmpRoot, store, '0.1.0');
    const v2 = await createReleasePayload(tmpRoot, '0.2.0');
    const v3 = await createReleasePayload(tmpRoot, '0.3.0');

    let busy = true;
    const restartPaused = createDeferred();
    const releaseRestart = createDeferred();
    const firstRestartErr = new Error('FIRST_RESTART_FAILED');
    const restarts: string[] = [];
    let restartCalls = 0;

    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      pollIntervalMs: 60_000,
      probes: { hasActiveRemoteDesktop: () => busy },
      requestRestart: async (version) => {
        restartCalls++;
        if (restartCalls === 1) {
          restartPaused.resolve();
          await releaseRestart.promise;
          throw firstRestartErr;
        }
        restarts.push(version);
      },
    });
    await controller.init();

    await controller.stageUpgrade({ version: '0.2.0', sourceDir: v2.dir, sha256: v2.sha256 });
    busy = false;

    const applyPromise = controller.tryApplyIfIdle();
    await restartPaused.promise;

    const stagePromise = controller.stageUpgrade({
      version: '0.3.0',
      sourceDir: v3.dir,
      sha256: v3.sha256,
    });
    await flushMicrotasks();

    releaseRestart.resolve();

    await expect(applyPromise).rejects.toBe(firstRestartErr);
    const stageSnap = await stagePromise;
    controller.dispose();

    expect(stageSnap.stagedVersion).toBe('0.3.0');
    expect(stageSnap.status).toBe('applying');
    expect(restarts).toEqual(['0.3.0']);

    const record = await store.readUpgradeRecord();
    expect(record.activeVersion).toBe('0.3.0');
    expect(record.pendingCommitVersion).toBe('0.3.0');
    expect(record.previousVersion).toBe('0.1.0');

    await assertThreeCrashRollback(store, '0.1.0', '0.3.0');
  });

  it('skips queued stageUpgrade and tryApplyIfIdle after dispose without mutating disk or state', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-dispose-queued'));
    await seedInstalledVersion(tmpRoot, store, '0.1.0');
    const v2 = await createReleasePayload(tmpRoot, '0.2.0', 'queued-dispose');
    const v3 = await createReleasePayload(tmpRoot, '0.3.0', 'queued-dispose');

    let busy = true;
    const restarts: string[] = [];
    const stateChanges: string[] = [];
    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      pollIntervalMs: 60_000,
      probes: { hasActiveRemoteDesktop: () => busy },
      requestRestart: (version) => {
        restarts.push(version);
      },
      onStateChange: (snap) => {
        stateChanges.push(`${snap.status}:${snap.stagedVersion ?? 'null'}`);
      },
    });
    await controller.init();

    const firstStagePaused = createDeferred();
    const releaseFirstStage = createDeferred();
    const origStage = store.stageVersion.bind(store);
    const stageSpy = vi.spyOn(store, 'stageVersion').mockImplementation(async (params) => {
      if (params.version === '0.2.0') {
        const result = await origStage(params);
        firstStagePaused.resolve();
        await releaseFirstStage.promise;
        return result;
      }
      return origStage(params);
    });
    const activateSpy = vi.spyOn(store, 'activateStagedVersion');

    const firstStagePromise = controller.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2.dir,
      sha256: v2.sha256,
    });
    await firstStagePaused.promise;

    const recordBeforeDispose = await store.readUpgradeRecord();
    busy = false;
    const queuedStagePromise = controller.stageUpgrade({
      version: '0.3.0',
      sourceDir: v3.dir,
      sha256: v3.sha256,
    });
    const queuedApplyPromise = controller.tryApplyIfIdle();
    await flushMicrotasks();

    controller.dispose();
    releaseFirstStage.resolve();

    await expect(firstStagePromise).rejects.toThrow('CINDY_DAEMON_UPGRADING');
    await expect(queuedStagePromise).rejects.toThrow('CINDY_DAEMON_UPGRADING');
    await expect(queuedApplyPromise).resolves.toEqual({
      applied: false,
      reasons: ['already-applying'],
    });

    expect(stageSpy).toHaveBeenCalledTimes(1);
    expect(activateSpy).not.toHaveBeenCalled();
    expect(restarts).toEqual([]);
    expect(stateChanges).toEqual([]);
    expect(controller.getSnapshot().stagedVersion).toBeNull();
    expect(await store.readUpgradeRecord()).toEqual(recordBeforeDispose);
  });

  it('keeps rollback protection intact after requestRestart fails and allows retry', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-restart-fail-retry'));
    await seedInstalledVersion(tmpRoot, store, '0.1.0');
    const v2 = await createReleasePayload(tmpRoot, '0.2.0', 'retry');

    let busy = true;
    let shouldFailRestart = true;
    const restartErr = new Error('RESTART_IPC_FAILED');
    const restarts: string[] = [];

    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      pollIntervalMs: 60_000,
      probes: { hasActiveRemoteDesktop: () => busy },
      requestRestart: async (version) => {
        if (shouldFailRestart) throw restartErr;
        restarts.push(version);
      },
    });
    await controller.init();

    await controller.stageUpgrade({ version: '0.2.0', sourceDir: v2.dir, sha256: v2.sha256 });
    busy = false;

    await expect(controller.tryApplyIfIdle()).rejects.toBe(restartErr);

    const afterFail = await store.readUpgradeRecord();
    expect(afterFail.activeVersion).toBe('0.2.0');
    expect(afterFail.pendingCommitVersion).toBe('0.2.0');
    expect(afterFail.previousVersion).toBe('0.1.0');
    expect(controller.isApplying).toBe(false);

    shouldFailRestart = false;
    const retried = await controller.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2.dir,
      sha256: v2.sha256,
    });
    controller.dispose();

    expect(retried.status).toBe('applying');
    expect(restarts).toEqual(['0.2.0']);
    expect(await store.readActiveVersion()).toBe('0.2.0');

    const afterRetry = await store.readUpgradeRecord();
    expect(afterRetry.activeVersion).toBe('0.2.0');
    expect(afterRetry.pendingCommitVersion).toBe('0.2.0');
    expect(afterRetry.previousVersion).toBe('0.1.0');

    await assertThreeCrashRollback(store, '0.1.0', '0.2.0');
  });

  it('does not deadlock or drop a queued tryApplyIfIdle after stageUpgrade finishes busy', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-queued-apply'));
    await seedInstalledVersion(tmpRoot, store, '0.1.0');
    const v2 = await createReleasePayload(tmpRoot, '0.2.0', 'queued');

    let busy = true;
    const restarts: string[] = [];
    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      pollIntervalMs: 60_000,
      probes: { hasActiveRemoteDesktop: () => busy },
      requestRestart: (version) => {
        restarts.push(version);
      },
    });
    await controller.init();

    const stagePaused = createDeferred();
    const releaseStage = createDeferred();
    const origWrite = store.writeUpgradeRecord.bind(store);
    vi.spyOn(store, 'writeUpgradeRecord').mockImplementation(async (record: PersistedUpgradeRecord) => {
      if (record.stagedVersion === '0.2.0' && record.pendingCommitVersion === null) {
        stagePaused.resolve();
        await releaseStage.promise;
      }
      return origWrite(record);
    });

    const stagePromise = controller.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2.dir,
      sha256: v2.sha256,
    });
    await stagePaused.promise;

    const queuedApply = controller.tryApplyIfIdle();
    await flushMicrotasks();

    releaseStage.resolve();
    const [snap, queuedResult] = await Promise.all([stagePromise, queuedApply]);
    expect(snap.status).toBe('staged-waiting-idle');
    expect(queuedResult).toEqual({ applied: false, reasons: ['remote-desktop-active'] });

    busy = false;
    const applyResult = await controller.tryApplyIfIdle();
    controller.dispose();

    expect(applyResult).toEqual({ applied: true, reasons: [] });
    expect(restarts).toEqual(['0.2.0']);
    const rec = await store.readUpgradeRecord();
    expect(rec.activeVersion).toBe('0.2.0');
    expect(rec.pendingCommitVersion).toBe('0.2.0');
  });

  it('preserves normal upgrade, already-latest rejection, and no-staged-update behavior', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon-normal'));
    await seedInstalledVersion(tmpRoot, store, '0.1.0');
    const v1 = await createReleasePayload(tmpRoot, '0.1.0', 'same');
    const v2 = await createReleasePayload(tmpRoot, '0.2.0', 'next');

    const restarts: string[] = [];
    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      pollIntervalMs: 60_000,
      probes: { hasActiveRemoteDesktop: () => false },
      requestRestart: (version) => {
        restarts.push(version);
      },
    });
    await controller.init();

    expect(await controller.tryApplyIfIdle()).toEqual({
      applied: false,
      reasons: ['no-staged-update'],
    });
    expect(restarts).toEqual([]);

    await expect(
      controller.stageUpgrade({ version: '0.1.0', sourceDir: v1.dir, sha256: v1.sha256 }),
    ).rejects.toThrow(/NON_UPGRADE_VERSION/);
    expect(restarts).toEqual([]);
    expect((await store.readUpgradeRecord()).stagedVersion).toBeNull();

    const snap = await controller.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2.dir,
      sha256: v2.sha256,
    });
    controller.dispose();

    expect(snap.status).toBe('applying');
    expect(restarts).toEqual(['0.2.0']);
    expect(await store.readActiveVersion()).toBe('0.2.0');
    const activatedRecord = await store.readUpgradeRecord();
    expect(activatedRecord.pendingCommitVersion).toBe('0.2.0');

    const committed = await store.commitRunningVersion('0.2.0');
    expect(committed.activeVersion).toBe('0.2.0');
    expect(committed.pendingCommitVersion).toBeNull();
    expect(committed.stagedVersion).toBeNull();
  });
});
