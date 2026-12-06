/**
 * 测试价值
 * - 生产入口与可观察结果：验证 VersionedDaemonStore 与 RemoteDaemonUpgradeController 的
 *   SHA-256 校验、有活跃远程桌面连接时延迟升级、断线宽限期防抖、探针异常 fail-closed、
 *   以及新版本连续启动失败自动回滚到 previous 版本。
 * - Bug／规则依据：docs/remote-daemon-architecture.md（远程桌面仅在无人连接且静默冷却后升级）。
 * - 现有覆盖缺口：新增守护进程自升级状态机，覆盖全部阻断原因与回滚路径。
 * - 最小失败输入：活跃远程桌面下调用 stageUpgrade；若未阻断会立即触发 requestRestart。
 * - tier：unit（使用 os.tmpdir 隔离目录 + vi.useFakeTimers，无真实等待）。
 */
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
    // Seed running v0.1.0 directory so `previous` pointer can reference it.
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

    // 1. Stage v0.2.0 while a remote desktop viewer is connected -> MUST stay deferred!
    const staged = await controller.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2.dir,
      sha256: v2.sha256,
    });
    expect(staged.status).toBe('staged-waiting-idle');
    expect(staged.stagedVersion).toBe('0.2.0');
    expect(staged.blockReasons).toEqual(['remote-desktop-active']);
    expect(restarts).toHaveLength(0);
    // Currently active version MUST still be v0.1.0.
    expect(await store.readActiveVersion()).toBe('0.1.0');

    // 2. Viewer disconnects -> MUST wait out 60s grace window!
    remoteDesktopActive = false;
    controller.notifyActivityChanged();
    expect(controller.getSnapshot().blockReasons).toEqual(['disconnect-grace-period']);

    // Advance 30s -> still within grace period.
    clock += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(restarts).toHaveLength(0);

    // 3. Viewer reconnects before grace expires -> resets quiet period, NEVER restarts!
    remoteDesktopActive = true;
    controller.notifyActivityChanged();
    expect(controller.getSnapshot().blockReasons).toEqual(['remote-desktop-active']);

    // 4. Viewer disconnects again, but away privacy cover is up -> stays blocked!
    remoteDesktopActive = false;
    awayCoverActive = true;
    controller.notifyActivityChanged();
    clock += 90_000;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(controller.getSnapshot().blockReasons).toEqual(['away-privacy-cover-active']);
    expect(restarts).toHaveLength(0);

    // 5. Away cover drops, active file transfer still running -> stays blocked!
    awayCoverActive = false;
    mediaTransferActive = true;
    controller.notifyActivityChanged();
    expect(controller.getSnapshot().blockReasons).toEqual(['media-transfer-active']);

    // 6. All activity ends; after full 60s quiet period -> activates v0.2.0 and restarts!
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

    // Probe recovers -> activates v0.2.0 (pendingCommitVersion = '0.2.0', applyAttempts = 0).
    probeExplodes = false;
    const applied = await controller.tryApplyIfIdle();
    expect(applied.applied).toBe(true);
    expect(await store.readActiveVersion()).toBe('0.2.0');
    controller.dispose();

    // Simulate v0.2.0 failing to commit twice on startup -> 3rd check rolls back to v0.1.0!
    const firstBoot = await store.evaluateStartupRollback({ maxAttempts: 2 });
    expect(firstBoot.rolledBack).toBe(false);
    const secondBoot = await store.evaluateStartupRollback({ maxAttempts: 2 });
    expect(secondBoot.rolledBack).toBe(false);
    const thirdBoot = await store.evaluateStartupRollback({ maxAttempts: 2 });
    expect(thirdBoot.rolledBack).toBe(true);
    expect(thirdBoot.restoredVersion).toBe('0.1.0');
    expect(await store.readActiveVersion()).toBe('0.1.0');
  });
});
