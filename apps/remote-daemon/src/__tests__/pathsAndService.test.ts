import fs from 'node:fs/promises';
import os from 'node:os';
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
import { readDaemonRelease } from '../service/release.js';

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
    expect(mac.content).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(mac.content).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/);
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
    const state = "C:\\Users\\O''Connor\\AppData\\Local\\CindyGlobal\\remote-daemon\\state";
    expect(win.content).toContain(`New-ScheduledTaskAction -Execute '${state}\\cindy-remote-launcher-v2.exe'`);
    expect(win.content).toContain(`$current.Execute -eq '${state}\\cindy-remote-launcher.exe' -and $current.Arguments -eq $action.Arguments`);
    expect(win.content).toContain("$current.Execute -eq 'C:\\Program Files\\nodejs\\node.exe' -and $current.Arguments -eq");
    expect(win.content).toContain('-Argument \'"C:\\Program Files\\nodejs\\node.exe" ');
    expect(win.content).toContain('-LogonType Interactive -RunLevel Limited');
    expect(win.content).toContain('-RestartCount 999');
    expect(win.content).toContain("O''Connor");
    expect(win.content).toContain('state\\supervisor.mjs" supervise');
    expect(win.content).toContain('--root "C:\\Users\\O\'\'Connor\\AppData\\Local\\CindyGlobal\\remote-daemon"');
    expect(win.content).toContain(
      "[pscustomobject]@{ state = 'single'; execute = $currentExecute; arguments = $currentArguments } | ConvertTo-Json -Compress",
    );
    expect(win.content).not.toContain("Write-Output 'TASK_CURRENT'");
    for (const state of ['unexpected', 'missing']) {
      expect(win.content).toContain(`Write-Output '{"state":"${state}"}'`);
    }
  });

  it('rejects a macOS daemon release missing cindy-viewer-display and accepts a complete release', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-release-check-'));
    try {
      const sourceDir = path.join(dir, 'release');
      const manifestFile = path.join(dir, 'manifest.json');
      const metadata = { version: '0.1.999', platform: 'darwin', arch: 'arm64' };
      const manifest = { ...metadata, sha256: 'a'.repeat(64) };
      await fs.mkdir(sourceDir, { recursive: true });
      await fs.writeFile(path.join(sourceDir, 'version.json'), JSON.stringify(metadata));
      await fs.writeFile(manifestFile, JSON.stringify(manifest));

      const helpers = [
        'cindy-remote-media',
        'cindy-macos-h264-capture',
        'cindy-macos-desktop-input',
        'cindy-recovery-key',
        'cindy-remote-desktop-menu',
        'cindy-viewer-display',
      ];
      const files = [
        'daemon.mjs',
        'core.wasm',
        'native/node',
        ...helpers.map((name) => `native/${name}`),
        'CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon',
        'CindyRemoteDaemon.app/Contents/Resources/core.wasm',
        ...helpers.map((name) => `CindyRemoteDaemon.app/Contents/Resources/tools/remote-desktop/${name}`),
      ];
      for (const rel of files) {
        const abs = path.join(sourceDir, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, 'ok');
      }

      const ok = await readDaemonRelease(sourceDir, manifestFile, { platform: 'darwin', arch: 'arm64' });
      expect(ok.version).toBe('0.1.999');

      await fs.rm(path.join(sourceDir, 'native/cindy-viewer-display'));
      await expect(
        readDaemonRelease(sourceDir, manifestFile, { platform: 'darwin', arch: 'arm64' }),
      ).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
