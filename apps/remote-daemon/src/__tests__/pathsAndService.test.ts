/**
 * 测试价值
 * - 生产入口与可观察结果：验证 resolveRemoteDaemonRoot、assertDaemonRootOutsideAppInstall、
 *   versionDirectoryFor 与 buildPlatformServiceSpec 在 macOS / Windows / Linux 下的独立路径边界与服务配置输出。
 * - Bug／规则依据：docs/remote-daemon-architecture.md（独立安装目录不得位于主 Cindy 安装包内，防止升级清场）。
 * - 现有覆盖缺口：新增独立守护进程包，无既有路径与三端服务定义测试。
 * - 最小失败输入：把 daemonRoot 设为 Cindy.app 内部路径或传入含 `..` 的非法版本号。
 * - tier：unit（纯内存路径与字符串生成，无 I/O 或子进程）。
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertDaemonRootOutsideAppInstall,
  buildRemoteDaemonPaths,
  isPathInsideDirectory,
  isSafeVersionString,
  resolveRemoteDaemonRoot,
  versionDirectoryFor,
} from '../paths.js';
import { buildPlatformServiceSpec } from '../service/platformService.js';

describe('remote-daemon paths and install boundaries', () => {
  it('resolves independent roots outside main Cindy app directories on all 3 platforms', () => {
    const macRoot = resolveRemoteDaemonRoot({
      platform: 'darwin',
      homeDir: '/Users/tester',
      brandDirName: 'CindyGlobal',
    });
    expect(macRoot).toBe('/Users/tester/Library/Application Support/CindyGlobal/remote-daemon');
    expect(isPathInsideDirectory(macRoot, '/Applications/Cindy.app', 'darwin')).toBe(false);

    const winRoot = resolveRemoteDaemonRoot({
      platform: 'win32',
      homeDir: 'C:\\Users\\tester',
      localAppData: 'C:\\Users\\tester\\AppData\\Local',
      brandDirName: 'CindyGlobal',
    });
    expect(winRoot).toBe('C:\\Users\\tester\\AppData\\Local\\CindyGlobal\\remote-daemon');
    expect(isPathInsideDirectory(winRoot, 'C:\\Program Files\\Cindy', 'win32')).toBe(false);

    const linuxRoot = resolveRemoteDaemonRoot({
      platform: 'linux',
      homeDir: '/home/tester',
      xdgDataHome: '/home/tester/.local/share',
      brandDirName: 'CindyGlobal',
    });
    expect(linuxRoot).toBe('/home/tester/.local/share/cindyglobal/remote-daemon');
    expect(isPathInsideDirectory(linuxRoot, '/opt/Cindy', 'linux')).toBe(false);
  });

  it('refuses placing remote daemon inside main Cindy install directory', () => {
    expect(() =>
      assertDaemonRootOutsideAppInstall(
        '/Applications/Cindy.app/..sidecar/remote-daemon',
        '/Applications/Cindy.app',
        'darwin',
      ),
    ).toThrow(/REMOTE_DAEMON_ROOT_INSIDE_APP_DIR/);

    expect(() =>
      assertDaemonRootOutsideAppInstall(
        'C:\\Program Files\\Cindy\\resources\\remote-daemon',
        'C:\\Program Files\\Cindy',
        'win32',
      ),
    ).toThrow(/REMOTE_DAEMON_ROOT_INSIDE_APP_DIR/);
  });

  it('rejects unsafe version strings and path traversal', () => {
    const paths = buildRemoteDaemonPaths('/tmp/cindy-remote-test');
    expect(isSafeVersionString('0.2.1-beta.1')).toBe(true);
    expect(versionDirectoryFor(paths, '0.2.1')).toBe(path.resolve('/tmp/cindy-remote-test', 'versions', '0.2.1'));

    for (const bad of ['', '../escape', '0.1.0/../../etc', '.hidden', 'a b', '1.0.0.', 'CON', 'nul.txt']) {
      expect(isSafeVersionString(bad)).toBe(false);
      expect(() => versionDirectoryFor(paths, bad)).toThrow(/INVALID_DAEMON_VERSION/);
    }
  });

  it('generates macOS LaunchAgent, Linux systemd, and Windows task specs pointing outside current/', () => {
    const mac = buildPlatformServiceSpec({
      platform: 'darwin',
      homeDir: '/Users/tester',
      daemonRoot: '/Users/tester/Library/Application Support/CindyGlobal/remote-daemon',
      nodeExecutable: '/usr/local/bin/node',
    });
    expect(mac.unitPath).toBe('/Users/tester/Library/LaunchAgents/app.cindy.remote-daemon.plist');
    expect(mac.content).toContain('<key>KeepAlive</key>');
    expect(mac.content).toContain('/remote-daemon/state/supervisor.mjs');

    const linux = buildPlatformServiceSpec({
      platform: 'linux',
      homeDir: '/home/tester',
      daemonRoot: '/home/tester/.local/share/cindy/remote-daemon',
      nodeExecutable: '/usr/bin/node',
    });
    expect(linux.unitPath).toBe('/home/tester/.config/systemd/user/cindy-remote-daemon.service');
    expect(linux.content).toContain('Restart=always');
    expect(linux.content).toContain('KillMode=mixed');
    expect(linux.content).toContain('/remote-daemon/state/supervisor.mjs" supervise');

    const win = buildPlatformServiceSpec({
      platform: 'win32',
      homeDir: "C:\\Users\\O'Connor",
      daemonRoot: "C:\\Users\\O'Connor\\AppData\\Local\\CindyGlobal\\remote-daemon",
      nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
    });
    expect(win.content).toContain('Register-ScheduledTask');
    expect(win.content).toContain("O''Connor");
    expect(win.content).toContain('state\\supervisor.mjs" supervise');
    expect(win.content).toContain('--root "C:\\Users\\O\'\'Connor\\AppData\\Local\\CindyGlobal\\remote-daemon"');
  });
});
