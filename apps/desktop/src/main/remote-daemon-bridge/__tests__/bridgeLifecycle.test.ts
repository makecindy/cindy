/**
 * 测试价值
 * - 生产入口与可观察结果：验证 Desktop 侧 `remote-daemon-bridge` 的完整闭环：
 *   (1) 挂载运行中独立守护进程后自动同步初始设置、并在发现更高版本内置发布包时自动暂存（活跃远桌下延迟至空闲再升）；
 *   (2) `prepareRemoteDaemonForDesktopUpgrade` 同时通知守护进程进入上游升级态并落盘控制端 5 分钟续连提示，
 *       重启后 `restoreViewerResumeAfterUpgrade` 按同账号一次性消费恢复。
 * - Bug／规则依据：docs/remote-daemon-architecture.md（Desktop 桥接 + Viewer 升级续连 + 守护进程无人连才升级）。
 * - 现有覆盖缺口：index.desktop.ts 的自动暂存升级与 Viewer 升级前自动落盘钩子此前缺少单测覆盖。
 * - 最小失败输入：Desktop 升级退出时若未通知守护进程或未落盘 viewer hint，将丢失升级后自动续连与状态同步。
 * - tier：unit（本地 loopback 0 端口 + 临时目录，无真实等待，运行 < 1s）。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { RemoteDaemonServer } from '../../../../../remote-daemon/src/edge/daemonServer.js';
import { computeDirectorySha256 } from '../../../../../remote-daemon/src/upgrade/versionedStore.js';

let mockedUserDataDir = '';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '2.1.0',
    getPath: () => mockedUserDataDir,
    getAppPath: () => mockedUserDataDir,
  },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

describe('Desktop remote-daemon-bridge lifecycle', () => {
  let tmpRoot = '';
  let daemon: RemoteDaemonServer | null = null;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-desktop-rd-bridge-'));
    mockedUserDataDir = path.join(tmpRoot, 'userData');
    await fs.mkdir(mockedUserDataDir, { recursive: true });
  });

  afterEach(async () => {
    const mod = await import('../index.desktop.js');
    mod.registerActiveViewerTargetProvider(null);
    mod.getActiveRemoteDaemonBridge()?.disconnect();
    if (daemon) await daemon.close();
    daemon = null;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('attaches to running daemon, syncs initial settings, auto-stages newer daemon release while deferring active remote desktop, and persists viewer upgrade resume hint', async () => {
    const mod = await import('../index.desktop.js');

    const daemonRoot = path.join(tmpRoot, 'daemon');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
    });
    await daemon.start();

    // Start an active remote desktop session BEFORE Desktop attaches with a newer bundled daemon v0.2.0.
    const started = (await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '1', control: true },
    ])) as { lease: string };
    expect(started.lease).toBeTruthy();

    const bundledDir = path.join(tmpRoot, 'bundled-v0.2.0');
    await fs.mkdir(bundledDir, { recursive: true });
    await fs.writeFile(path.join(bundledDir, 'daemon.mjs'), '// v0.2.0\n', 'utf8');
    await fs.writeFile(
      path.join(bundledDir, 'version.json'),
      JSON.stringify({ version: '0.2.0' }),
      'utf8',
    );
    const bundled = await mod.resolveBundledRemoteDaemonRelease({ devDir: bundledDir });
    expect(bundled?.version).toBe('0.2.0');
    expect(bundled?.sha256).toBe(await computeDirectorySha256(bundledDir));

    const attached = await mod.attachToIndependentRemoteDaemon({
      rootDir: daemonRoot,
      onInvoke: async (_src, channel) => ({ ok: true, channel }),
      initialSettings: {
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['revoked-peer'],
      },
      bundledRelease: bundled,
    });
    expect(attached).toBe(true);
    expect(mod.isRemoteDesktopDelegatedToDaemon()).toBe(true);

    // Wait briefly via event loop for async stage + settings-sync frames to land.
    await vi.waitFor(() => {
      expect(daemon!.getSettings().revokedControllers).toEqual(['revoked-peer']);
      expect(daemon!.upgradeController.getSnapshot().stagedVersion).toBe('0.2.0');
    });
    expect(daemon.upgradeController.getSnapshot().status).toBe('staged-waiting-idle');
    expect(daemon.upgradeController.getSnapshot().blockReasons).toEqual(['remote-desktop-active']);

    // Register an active Viewer target and trigger Desktop upgrade preparation!
    mod.registerActiveViewerTargetProvider(() => ({
      ownerKey: 'owner-dash',
      deviceId: 'mac-mini-office',
      deviceName: 'Mac mini',
    }));
    mod.prepareRemoteDaemonForDesktopUpgrade('2.2.0');

    await vi.waitFor(async () => {
      const exists = await fs
        .access(mod.viewerResumeHintPath())
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(true);
      expect(daemon!.getStatus().upstream.upgrading).toBe(true);
    });

    // After upgrade relaunch, same owner restores hint once and consumes it.
    const restored = await mod.restoreViewerResumeAfterUpgrade('owner-dash');
    expect(restored?.deviceId).toBe('mac-mini-office');
    expect(restored?.deviceName).toBe('Mac mini');
    expect(await mod.restoreViewerResumeAfterUpgrade('owner-dash')).toBeNull();

    // A different owner cannot read a saved hint and purges it fail-closed.
    await mod.persistViewerResumeBeforeUpgrade({
      ownerKey: 'owner-dash',
      deviceId: 'mac-mini-office',
    });
    expect(await mod.restoreViewerResumeAfterUpgrade('other-owner')).toBeNull();
    expect(await mod.restoreViewerResumeAfterUpgrade('owner-dash')).toBeNull();
  });
});
