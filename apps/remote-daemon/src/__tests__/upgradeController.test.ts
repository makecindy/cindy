import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compareSemver,
  computeDirectorySha256,
  VersionedDaemonStore,
} from '../upgrade/versionedStore.js';
import { RemoteDaemonUpgradeController } from '../upgrade/upgradeController.js';

async function createReleasePayload(baseDir: string, version: string, extraContent = 'ok'): Promise<{
  dir: string;
  sha256: string;
}> {
  const dir = path.join(baseDir, `payload-${version}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'daemon.mjs'), `// version ${version} ${extraContent}\n`, 'utf8');
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ version }), 'utf8');
  const sha256 = await computeDirectorySha256(dir);
  return { dir, sha256 };
}

describe('VersionedDaemonStore and RemoteDaemonUpgradeController', () => {
  let tmpRoot = '';

  beforeEach(async () => {
    vi.useFakeTimers();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-upgrade-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('reserves a bounded restart only after the remote session and disconnect grace period end', async () => {
    const store = new VersionedDaemonStore(tmpRoot);
    let active = true;
    let now = 100;
    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '1.0.0', store, requestRestart: vi.fn(), now: () => now, disconnectGraceMs: 200,
      probes: { hasActiveRemoteDesktop: () => active },
    });
    await controller.init();
    expect(controller.reserveIdleRestart()).toBe(false);
    active = false;
    expect(controller.reserveIdleRestart()).toBe(false);
    now += 201;
    expect(controller.reserveIdleRestart()).toBe(true);
    expect(controller.reserveIdleRestart()).toBe(false);
    expect(controller.getSnapshot().status).toBe('applying');
    await expect(controller.stageUpgrade({ version: '2.0.0', sourceDir: tmpRoot, sha256: '0'.repeat(64) }))
      .rejects.toThrow('CINDY_DAEMON_UPGRADING');
    now += 15001;
    expect(controller.isApplying).toBe(false);
    controller.dispose();
    expect(controller.reserveIdleRestart()).toBe(false);
  });

  it('compares semantic versions monotonically including pre-releases', () => {
    expect(compareSemver('0.2.0', '0.1.9')).toBe(1);
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0);
    expect(compareSemver('0.1.0', '0.2.0')).toBe(-1);
    expect(compareSemver('0.2.0', '0.2.0-beta.1')).toBe(1);
  });

  it('rejects tampered SHA-256, symlinks inside payload, and non-upgrade versions', async () => {
    const store = new VersionedDaemonStore(path.join(tmpRoot, 'daemon'));
    const good = await createReleasePayload(tmpRoot, '0.2.0');

    await expect(
      store.stageVersion({
        version: '0.2.0',
        sourceDir: good.dir,
        expectedSha256: '0'.repeat(64),
        runningVersion: '0.1.0',
      }),
    ).rejects.toThrow(/SHA256_MISMATCH/);

    await expect(
      store.stageVersion({
        version: '0.1.0',
        sourceDir: good.dir,
        expectedSha256: good.sha256,
        runningVersion: '0.1.0',
      }),
    ).rejects.toThrow(/NON_UPGRADE_VERSION/);

    const symlinkDir = path.join(tmpRoot, 'payload-symlink');
    const outsideTarget = path.join(tmpRoot, 'outside-target');
    await fs.mkdir(symlinkDir, { recursive: true });
    await fs.mkdir(outsideTarget, { recursive: true });
    await fs.symlink(
      outsideTarget,
      path.join(symlinkDir, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(
      store.stageVersion({
        version: '0.2.0',
        sourceDir: symlinkDir,
        expectedSha256: good.sha256,
        runningVersion: '0.1.0',
      }),
    ).rejects.toThrow(/STAGED_RELEASE_SYMLINK_REJECTED/);
  });

  it('defers upgrade while remote desktop is active, waits out disconnect grace, and applies only when idle', async () => {
    let clock = 1_000_000;
    let remoteDesktopActive = true;
    let awayCoverActive = false;
    let mediaTransferActive = false;
    const restarts: Array<{ version: string; activeDir: string }> = [];

    const daemonRoot = path.join(tmpRoot, 'daemon');
    const store = new VersionedDaemonStore(daemonRoot);
    await store.ensureLayout();
    const v1 = await createReleasePayload(tmpRoot, '0.1.0');
    await store.stageVersion({
      version: '0.1.0',
      sourceDir: v1.dir,
      expectedSha256: v1.sha256,
      runningVersion: '0.0.1',
    });
    await store.activateStagedVersion('0.0.1');
    await store.commitRunningVersion('0.1.0');

    const v2 = await createReleasePayload(tmpRoot, '0.2.0');

    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 60_000,
      pollIntervalMs: 10_000,
      now: () => clock,
      probes: {
        hasActiveRemoteDesktop: () => remoteDesktopActive,
        isAwayPrivacyCoverActive: () => awayCoverActive,
        hasActiveMediaOrFileTransfers: () => mediaTransferActive,
      },
      requestRestart: (version, activeDir) => {
        restarts.push({ version, activeDir });
      },
    });
    await controller.init();

    const staged = await controller.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2.dir,
      sha256: v2.sha256,
    });
    expect(staged.status).toBe('staged-waiting-idle');
    expect(staged.stagedVersion).toBe('0.2.0');
    expect(staged.blockReasons).toEqual(['remote-desktop-active']);
    expect(restarts).toHaveLength(0);
    expect(await store.readActiveVersion()).toBe('0.1.0');

    remoteDesktopActive = false;
    controller.notifyActivityChanged();
    expect(controller.getSnapshot().blockReasons).toEqual(['disconnect-grace-period']);

    clock += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(restarts).toHaveLength(0);

    remoteDesktopActive = true;
    controller.notifyActivityChanged();
    expect(controller.getSnapshot().blockReasons).toEqual(['remote-desktop-active']);

    remoteDesktopActive = false;
    awayCoverActive = true;
    controller.notifyActivityChanged();
    clock += 90_000;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(controller.getSnapshot().blockReasons).toEqual(['away-privacy-cover-active']);
    expect(restarts).toHaveLength(0);

    awayCoverActive = false;
    mediaTransferActive = true;
    controller.notifyActivityChanged();
    expect(controller.getSnapshot().blockReasons).toEqual(['media-transfer-active']);

    clock += 9_999;
    await vi.advanceTimersByTimeAsync(9_999);
    mediaTransferActive = false;
    controller.notifyActivityChanged();
    clock += 59_999;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(await controller.tryApplyIfIdle()).toEqual({
      applied: false,
      reasons: ['disconnect-grace-period'],
    });
    expect(restarts).toHaveLength(0);
    clock += 1;
    await vi.advanceTimersByTimeAsync(1);
    await controller.waitForPendingApply();

    expect(restarts).toHaveLength(1);
    expect(restarts[0].version).toBe('0.2.0');
    expect(await store.readActiveVersion()).toBe('0.2.0');

    controller.dispose();
  });

  it('fails closed when a busy probe throws and automatically rolls back a crashing new version', async () => {
    const daemonRoot = path.join(tmpRoot, 'daemon-rollback');
    const store = new VersionedDaemonStore(daemonRoot);
    await store.ensureLayout();

    const v1 = await createReleasePayload(tmpRoot, '0.1.0');
    await store.stageVersion({
      version: '0.1.0',
      sourceDir: v1.dir,
      expectedSha256: v1.sha256,
      runningVersion: '0.0.1',
    });
    await store.activateStagedVersion('0.0.1');
    await store.commitRunningVersion('0.1.0');

    const v2 = await createReleasePayload(tmpRoot, '0.2.0');
    let probeExplodes = true;
    const restarts: string[] = [];

    const controller = new RemoteDaemonUpgradeController({
      runningVersion: '0.1.0',
      store,
      disconnectGraceMs: 0,
      probes: {
        hasActiveRemoteDesktop: () => {
          if (probeExplodes) throw new Error('probe-io-failure');
          return false;
        },
      },
      requestRestart: (version) => {
        restarts.push(version);
      },
    });
    await controller.init();

    const snap = await controller.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2.dir,
      sha256: v2.sha256,
    });
    expect(snap.blockReasons).toEqual(['remote-desktop-probe-failed']);
    expect(restarts).toHaveLength(0);

    probeExplodes = false;
    const applied = await controller.tryApplyIfIdle();
    expect(applied.applied).toBe(true);
    expect(await store.readActiveVersion()).toBe('0.2.0');
    controller.dispose();

    const firstBoot = await store.evaluateStartupRollback({ maxAttempts: 2 });
    expect(firstBoot.rolledBack).toBe(false);
    const secondBoot = await store.evaluateStartupRollback({ maxAttempts: 2 });
    expect(secondBoot.rolledBack).toBe(false);
    const thirdBoot = await store.evaluateStartupRollback({ maxAttempts: 2 });
    expect(thirdBoot.rolledBack).toBe(true);
    expect(thirdBoot.restoredVersion).toBe('0.1.0');
    expect(await store.readActiveVersion()).toBe('0.1.0');

    const restored = new VersionedDaemonStore(daemonRoot);
    await restored.commitRunningVersion('0.1.0');
    const retry = {
      version: '0.2.0',
      sourceDir: v2.dir,
      expectedSha256: v2.sha256.toUpperCase(),
      runningVersion: '0.1.0',
    };
    await expect(restored.stageVersion(retry)).rejects.toThrow('RELEASE_PREVIOUSLY_ROLLED_BACK');
    expect((await restored.readUpgradeRecord()).stagedVersion).toBeNull();
    expect(await restored.readActiveVersion()).toBe('0.1.0');

    const repaired = await createReleasePayload(tmpRoot, '0.2.0', 'fixed');
    await restored.stageVersion({ ...retry, expectedSha256: repaired.sha256 });
    await restored.activateStagedVersion('0.1.0');
    expect(await restored.readActiveVersion()).toBe('0.2.0');
  });
});
