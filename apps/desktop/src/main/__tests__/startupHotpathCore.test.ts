import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_DEV_SHORTCUT_CLEANUP_MARKER,
  buildLegacyDevShortcutPowerShellScript,
  cleanupLegacyDevShortcutOnce,
  createAppDisplayVersionCache,
} from '../startupHotpathCore.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-hotpath-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('createAppDisplayVersionCache', () => {
  it('caches packaged version without spawning git', async () => {
    const getVersion = vi.fn(() => '1.2.3');
    const readGitTextSync = vi.fn(() => 'main');
    const readGitTextAsync = vi.fn(async () => 'main');
    const cache = createAppDisplayVersionCache({
      isPackaged: () => true,
      getVersion,
      readGitTextSync,
      readGitTextAsync,
    });

    expect(cache.get()).toEqual({ display: '1.2.3', detail: '1.2.3' });
    expect(cache.get()).toEqual({ display: '1.2.3', detail: '1.2.3' });
    expect(await cache.prewarm()).toEqual({ display: '1.2.3', detail: '1.2.3' });
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(readGitTextSync).not.toHaveBeenCalled();
    expect(readGitTextAsync).not.toHaveBeenCalled();
  });

  it('prewarms dev git info asynchronously so subsequent sync get calls avoid execFileSync', async () => {
    const readGitTextSync = vi.fn(() => 'should-not-run');
    const readGitTextAsync = vi.fn(async (args: readonly string[]) =>
      args[0] === 'branch' ? 'perf/test' : 'a1b2c3d',
    );
    const cache = createAppDisplayVersionCache({
      isPackaged: () => false,
      getVersion: () => '2.0.0',
      readGitTextSync,
      readGitTextAsync,
    });

    const [firstPrewarm, secondPrewarm] = await Promise.all([cache.prewarm(), cache.prewarm()]);
    expect(firstPrewarm).toEqual({
      display: '2.0.0 · perf/test@a1b2c3d',
      detail: '2.0.0 · perf/test@a1b2c3d',
    });
    expect(secondPrewarm).toBe(firstPrewarm);
    expect(cache.get()).toBe(firstPrewarm);
    expect(cache.get()).toBe(firstPrewarm);
    expect(readGitTextAsync).toHaveBeenCalledTimes(2);
    expect(readGitTextSync).not.toHaveBeenCalled();
  });

  it('computes sync once on cold dev get and reuses cache on repeat calls and prewarm', async () => {
    const readGitTextSync = vi.fn((args: readonly string[]) =>
      args[0] === 'branch' ? 'main' : 'deadbee',
    );
    const readGitTextAsync = vi.fn(async () => 'unused');
    const cache = createAppDisplayVersionCache({
      isPackaged: () => false,
      getVersion: () => '2.1.0',
      readGitTextSync,
      readGitTextAsync,
    });

    const first = cache.get();
    expect(first).toEqual({
      display: '2.1.0 · main@deadbee',
      detail: '2.1.0 · main@deadbee',
    });
    for (let i = 0; i < 10; i += 1) {
      expect(cache.get()).toBe(first);
    }
    expect(await cache.prewarm()).toBe(first);
    expect(readGitTextSync).toHaveBeenCalledTimes(2);
    expect(readGitTextAsync).not.toHaveBeenCalled();
  });

  it('handles detached HEAD, missing git metadata, and async prewarm errors', async () => {
    const detached = createAppDisplayVersionCache({
      isPackaged: () => false,
      getVersion: () => '3.0.0',
      readGitTextSync: (args) => (args[0] === 'branch' ? null : '1234567'),
      readGitTextAsync: async () => null,
    });
    expect(detached.get()).toEqual({
      display: '3.0.0 · 1234567',
      detail: '3.0.0 · 1234567',
    });

    const noGit = createAppDisplayVersionCache({
      isPackaged: () => false,
      getVersion: () => '3.0.0',
      readGitTextSync: () => null,
      readGitTextAsync: async () => null,
    });
    expect(noGit.get()).toEqual({ display: '3.0.0', detail: '3.0.0' });

    const failingAsync = createAppDisplayVersionCache({
      isPackaged: () => false,
      getVersion: () => '3.0.0',
      readGitTextSync: () => null,
      readGitTextAsync: async () => {
        throw new Error('git unavailable');
      },
    });
    expect(await failingAsync.prewarm()).toEqual({ display: '3.0.0', detail: '3.0.0' });
    expect(failingAsync.get()).toEqual({ display: '3.0.0', detail: '3.0.0' });
  });
});

describe('cleanupLegacyDevShortcutOnce', () => {
  it('skips immediately on non-win32 platforms or when APPDATA is missing', async () => {
    const scan = vi.fn(async () => ({ ok: true, stdout: '' }));
    expect(
      await cleanupLegacyDevShortcutOnce({
        platform: 'darwin',
        appData: '/tmp/appdata',
        userDataDir: '/tmp/userdata',
        isPackaged: true,
        runPowerShellScan: scan,
      }),
    ).toEqual({ status: 'skipped-platform' });

    expect(
      await cleanupLegacyDevShortcutOnce({
        platform: 'win32',
        appData: undefined,
        userDataDir: '/tmp/userdata',
        isPackaged: true,
        runPowerShellScan: scan,
      }),
    ).toEqual({ status: 'skipped-no-appdata' });

    expect(scan).not.toHaveBeenCalled();
  });

  it('persists a one-time marker after first packaged scan and skips subsequent startups', async () => {
    const root = createTempDir();
    const appData = path.join(root, 'appdata');
    const userDataDir = path.join(root, 'userdata');
    const startMenuDir = path.join(appData, 'Microsoft\\Windows\\Start Menu\\Programs');
    const knownLnk = path.join(startMenuDir, 'XdtMakerDev.lnk');
    fs.mkdirSync(startMenuDir, { recursive: true });
    fs.writeFileSync(knownLnk, 'legacy');

    const infos: string[] = [];
    const scan = vi.fn(async () => ({ ok: true, stdout: 'removed: C:\\old.lnk\n' }));

    const first = await cleanupLegacyDevShortcutOnce({
      platform: 'win32',
      appData,
      userDataDir,
      isPackaged: true,
      runPowerShellScan: scan,
      onInfo: (msg) => infos.push(msg),
    });

    expect(first).toEqual({
      status: 'cleaned',
      markerWritten: true,
      scanned: true,
      removedKnown: true,
    });
    expect(fs.existsSync(knownLnk)).toBe(false);
    const markerPath = path.join(userDataDir, LEGACY_DEV_SHORTCUT_CLEANUP_MARKER);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(infos).toHaveLength(2);

    const second = await cleanupLegacyDevShortcutOnce({
      platform: 'win32',
      appData,
      userDataDir,
      isPackaged: true,
      runPowerShellScan: scan,
    });

    expect(second).toEqual({ status: 'skipped-marker', markerPath });
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('re-runs in dev mode only if XdtMakerDev.lnk reappears after marker creation', async () => {
    const root = createTempDir();
    const appData = path.join(root, 'appdata');
    const userDataDir = path.join(root, 'userdata');
    const startMenuDir = path.join(appData, 'Microsoft\\Windows\\Start Menu\\Programs');
    const knownLnk = path.join(startMenuDir, 'XdtMakerDev.lnk');
    fs.mkdirSync(startMenuDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    const markerPath = path.join(userDataDir, LEGACY_DEV_SHORTCUT_CLEANUP_MARKER);
    fs.writeFileSync(markerPath, '{"version":1}\n');

    const scan = vi.fn(async () => ({ ok: true, stdout: '' }));
    expect(
      await cleanupLegacyDevShortcutOnce({
        platform: 'win32',
        appData,
        userDataDir,
        isPackaged: false,
        runPowerShellScan: scan,
      }),
    ).toEqual({ status: 'skipped-marker', markerPath });
    expect(scan).not.toHaveBeenCalled();

    fs.writeFileSync(knownLnk, 'recreated');
    const rerun = await cleanupLegacyDevShortcutOnce({
      platform: 'win32',
      appData,
      userDataDir,
      isPackaged: false,
      runPowerShellScan: scan,
    });
    expect(rerun).toEqual({
      status: 'cleaned',
      markerWritten: true,
      scanned: true,
      removedKnown: true,
    });
    expect(scan).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(knownLnk)).toBe(false);
  });

  it('does not persist marker when PowerShell scan fails and skips scan when Start Menu is absent', async () => {
    const root = createTempDir();
    const appData = path.join(root, 'appdata');
    const userDataDir = path.join(root, 'userdata');
    const startMenuDir = path.join(appData, 'Microsoft\\Windows\\Start Menu\\Programs');
    fs.mkdirSync(startMenuDir, { recursive: true });

    const warns: string[] = [];
    const failed = await cleanupLegacyDevShortcutOnce({
      platform: 'win32',
      appData,
      userDataDir,
      isPackaged: true,
      runPowerShellScan: async () => ({ ok: false, stdout: '', errorMessage: 'timed out' }),
      onWarn: (msg) => warns.push(msg),
    });

    expect(failed).toEqual({
      status: 'cleaned',
      markerWritten: false,
      scanned: true,
      removedKnown: false,
    });
    expect(fs.existsSync(path.join(userDataDir, LEGACY_DEV_SHORTCUT_CLEANUP_MARKER))).toBe(false);
    expect(warns.some((line) => line.includes('timed out'))).toBe(true);

    const absentAppData = path.join(root, 'missing-appdata');
    const scan = vi.fn(async () => ({ ok: true, stdout: '' }));
    const noStartMenu = await cleanupLegacyDevShortcutOnce({
      platform: 'win32',
      appData: absentAppData,
      userDataDir,
      isPackaged: true,
      runPowerShellScan: scan,
    });
    expect(noStartMenu).toEqual({
      status: 'cleaned',
      markerWritten: true,
      scanned: false,
      removedKnown: false,
    });
    expect(scan).not.toHaveBeenCalled();
  });

  it('swallows marker persistence errors with a warning', async () => {
    const root = createTempDir();
    const warns: string[] = [];
    const result = await cleanupLegacyDevShortcutOnce({
      platform: 'win32',
      appData: path.join(root, 'appdata'),
      userDataDir: path.join(root, 'userdata'),
      isPackaged: true,
      existsSync: () => false,
      writeMarker: async () => {
        throw new Error('EACCES');
      },
      onWarn: (msg) => warns.push(msg),
    });

    expect(result).toEqual({
      status: 'cleaned',
      markerWritten: false,
      scanned: false,
      removedKnown: false,
    });
    expect(warns.some((line) => line.includes('EACCES'))).toBe(true);
  });

  it('builds a PowerShell scan script that surfaces enumeration, shortcut read, and removal errors', () => {
    const script = buildLegacyDevShortcutPowerShellScript(
      "C:\\Users\\O'Brien\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs",
    );

    expect(script).toContain("O''Brien");
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain('$hadError = $false');
    expect(script).toContain('-LiteralPath $root -Recurse -Filter *.lnk -ErrorAction SilentlyContinue -ErrorVariable scanErrors');
    expect(script).toContain('Remove-Item -LiteralPath $item.FullName -Force -ErrorAction Stop');
    expect(script).not.toContain('catch {}');
    expect(script).toContain('$hadError = $true');
    expect(script).toContain('if ($scanErrors.Count -gt 0)');
    expect(script).toContain('if ($hadError) { exit 1 }');
  });

  it('logs partial removals and withholds the marker when PowerShell scan fails midway', async () => {
    const root = createTempDir();
    const appData = path.join(root, 'appdata');
    const userDataDir = path.join(root, 'userdata');
    const startMenuDir = path.join(appData, 'Microsoft\\Windows\\Start Menu\\Programs');
    fs.mkdirSync(startMenuDir, { recursive: true });

    const infos: string[] = [];
    const warns: string[] = [];
    const result = await cleanupLegacyDevShortcutOnce({
      platform: 'win32',
      appData,
      userDataDir,
      isPackaged: true,
      runPowerShellScan: async () => ({
        ok: false,
        stdout: 'removed: C:\\StartMenu\\dev1.lnk\n',
        errorMessage: 'failed: C:\\StartMenu\\dev2.lnk: access denied',
      }),
      onInfo: (msg) => infos.push(msg),
      onWarn: (msg) => warns.push(msg),
    });

    expect(result).toEqual({
      status: 'cleaned',
      markerWritten: false,
      scanned: true,
      removedKnown: false,
    });
    expect(fs.existsSync(path.join(userDataDir, LEGACY_DEV_SHORTCUT_CLEANUP_MARKER))).toBe(false);
    expect(infos).toEqual(['[AUMID] removed: C:\\StartMenu\\dev1.lnk']);
    expect(warns.some((line) => line.includes('access denied'))).toBe(true);
  });
});
