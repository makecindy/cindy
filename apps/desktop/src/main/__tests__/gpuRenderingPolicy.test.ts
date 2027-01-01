import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  collectPreReadyGpuPolicyDirs,
  configureGpuRenderingPolicy,
  createGpuCrashTracker,
  GPU_RENDERING_POLICY_FILE,
  isHardwareAccelerationDisabled,
  readPersistedGpuRenderingPolicy,
  recordGpuCrashLoopFallback,
  resetActiveGpuRenderingPolicyForTest,
} from '../gpuRenderingPolicy.js';
import {
  peekAttachedClientDataRoot,
  prepareAttachedClientDataDir,
} from '../attachedClientDataCore.js';
import { resolveVibrancyConfig } from '../vibrancyConfig.js';
import {
  createGpuFallbackArgument,
  readGpuFallbackFromArgv,
} from '../../shared/windowBackdrop.js';

function createFakeCommandLine(initial: Record<string, string> = {}) {
  const switches = new Map<string, string>(Object.entries(initial));
  const appendSwitch = vi.fn((name: string, value = '') => {
    switches.set(name, value);
  });
  return {
    switches,
    appendSwitch,
    commandLine: {
      hasSwitch: (name: string) => switches.has(name),
      getSwitchValue: (name: string) => switches.get(name) ?? '',
      appendSwitch,
    },
  };
}

const tempDirs: string[] = [];
function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-gpu-policy-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetActiveGpuRenderingPolicyForTest();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('gpuRenderingPolicy', () => {
  it('disables SkiaGraphite on macOS by default and merges with existing disable-features', () => {
    const { switches, commandLine } = createFakeCommandLine({
      'disable-features': 'FooFeature',
    });
    const disableHa = vi.fn();

    const result = configureGpuRenderingPolicy({
      platform: 'darwin',
      env: {},
      commandLine,
      disableHardwareAcceleration: disableHa,
      userDataDir: mkTempDir(),
      appVersion: '1.2.3',
    });

    expect(result).toEqual({
      hardwareAccelerationDisabled: false,
      fallbackReason: null,
      skiaGraphiteDisabled: true,
    });
    expect(disableHa).not.toHaveBeenCalled();
    expect(switches.get('disable-features')).toBe('FooFeature,SkiaGraphite');
  });

  it('allows opting back into SkiaGraphite via XDT_ENABLE_SKIA_GRAPHITE=1 and skips non-darwin', () => {
    const darwinOptIn = createFakeCommandLine();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: { XDT_ENABLE_SKIA_GRAPHITE: '1' },
        commandLine: darwinOptIn.commandLine,
        disableHardwareAcceleration: vi.fn(),
      }).skiaGraphiteDisabled,
    ).toBe(false);
    expect(darwinOptIn.appendSwitch).not.toHaveBeenCalled();

    const win = createFakeCommandLine();
    expect(
      configureGpuRenderingPolicy({
        platform: 'win32',
        env: {},
        commandLine: win.commandLine,
        disableHardwareAcceleration: vi.fn(),
      }).skiaGraphiteDisabled,
    ).toBe(false);
  });

  it('honors XDT_DISABLE_HARDWARE_ACCELERATION=1 and persists crash-loop fallback scoped to appVersion', () => {
    const dir = mkTempDir();
    const disableHaEnv = vi.fn();
    const envRes = configureGpuRenderingPolicy({
      platform: 'darwin',
      env: { XDT_DISABLE_HARDWARE_ACCELERATION: '1' },
      commandLine: createFakeCommandLine().commandLine,
      disableHardwareAcceleration: disableHaEnv,
      userDataDir: dir,
      appVersion: '1.0.0',
    });
    expect(envRes.hardwareAccelerationDisabled).toBe(true);
    expect(envRes.fallbackReason).toBe('env');
    expect(disableHaEnv).toHaveBeenCalledTimes(1);
    expect(isHardwareAccelerationDisabled()).toBe(true);

    expect(
      recordGpuCrashLoopFallback({ userDataDir: dir, appVersion: '1.0.0', crashCount: 3 }),
    ).toBe(true);
    expect(readPersistedGpuRenderingPolicy(dir)).toMatchObject({
      disableHardwareAcceleration: true,
      reason: 'gpu-crash-loop',
      appVersion: '1.0.0',
      crashCount: 3,
    });

    const disableSameVer = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: disableSameVer,
        userDataDir: dir,
        appVersion: '1.0.0',
      }),
    ).toMatchObject({ hardwareAccelerationDisabled: true, fallbackReason: 'gpu-crash-loop' });
    expect(disableSameVer).toHaveBeenCalledTimes(1);

    const disableBypassed = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: { XDT_DISABLE_HARDWARE_ACCELERATION: '0' },
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: disableBypassed,
        userDataDir: dir,
        appVersion: '1.0.0',
      }),
    ).toMatchObject({ hardwareAccelerationDisabled: false, fallbackReason: null });
    expect(disableBypassed).not.toHaveBeenCalled();

    const disableUpgraded = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: disableUpgraded,
        userDataDir: dir,
        appVersion: '1.0.1',
      }),
    ).toMatchObject({ hardwareAccelerationDisabled: false, fallbackReason: null, skiaGraphiteDisabled: true });
    expect(disableUpgraded).not.toHaveBeenCalled();
  });

  it('preserves explicit user override across upgrades and refuses crash-loop overwrite', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, GPU_RENDERING_POLICY_FILE),
      JSON.stringify({
        version: 1,
        disableHardwareAcceleration: true,
        reason: 'user',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }),
      'utf8',
    );
    expect(
      recordGpuCrashLoopFallback({ userDataDir: dir, appVersion: '2.0.0', crashCount: 4 }),
    ).toBe(false);
    const disableHa = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: disableHa,
        userDataDir: dir,
        appVersion: '2.0.0',
      }),
    ).toMatchObject({ hardwareAccelerationDisabled: true, fallbackReason: 'user' });
    expect(disableHa).toHaveBeenCalledTimes(1);
  });

  it('tracks GPU crashes in a sliding window and trips once at threshold', () => {
    const tracker = createGpuCrashTracker({ threshold: 3, windowMs: 60_000 });
    expect(tracker.record(1_000)).toEqual({ crashCount: 1, thresholdReached: false });
    expect(tracker.record(10_000)).toEqual({ crashCount: 2, thresholdReached: false });
    expect(tracker.record(65_000)).toEqual({ crashCount: 2, thresholdReached: false });
    expect(tracker.record(69_000)).toEqual({ crashCount: 3, thresholdReached: true });
    expect(tracker.isTripped()).toBe(true);
    expect(tracker.record(69_500)).toEqual({ crashCount: 4, thresholdReached: false });
  });

  it('degrades vibrancy config to opaque surfaces and encodes argv fallback flag', () => {
    expect(
      resolveVibrancyConfig('cindy', true, 'darwin', { gpuFallback: true, desktopBlur: 12 }),
    ).toEqual({
      vibrancy: null,
      backgroundColor: '#1f1f1e',
    });
    expect(
      resolveVibrancyConfig('cindy', false, 'win32', { gpuFallback: true }),
    ).toEqual({
      vibrancy: null,
      backgroundColor: '#f8f8f6',
      backgroundMaterial: 'none',
    });
    expect(readGpuFallbackFromArgv(['--foo', createGpuFallbackArgument()])).toBe(true);
    expect(readGpuFallbackFromArgv(['--foo'])).toBe(false);
  });

  it.each(['EBUSY', 'EACCES', 'EPERM'] as const)(
    'retries transient %s rename lock when persisting initial crash-loop fallback on Windows',
    (code) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const dir = mkTempDir();
      const target = path.join(dir, GPU_RENDERING_POLICY_FILE);
      const realRename = fs.renameSync;
      let failuresRemaining = 2;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
        if (String(to) === target && failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw Object.assign(new Error(code), { code });
        }
        return realRename(from as never, to as never);
      }) as typeof fs.renameSync);
      try {
        expect(
          recordGpuCrashLoopFallback({ userDataDir: dir, appVersion: '3.0.0', crashCount: 3 }),
        ).toBe(true);
        expect(failuresRemaining).toBe(0);
        expect(readPersistedGpuRenderingPolicy(dir)).toMatchObject({
          disableHardwareAcceleration: true,
          reason: 'gpu-crash-loop',
          appVersion: '3.0.0',
          crashCount: 3,
        });
        expect(fs.readdirSync(dir)).toEqual([GPU_RENDERING_POLICY_FILE]);
      } finally {
        renameSpy.mockRestore();
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    },
  );

  it.each(['EBUSY', 'EPERM', 'EEXIST'] as const)(
    'retries or swaps atomically on %s when overwriting an existing crash-loop policy',
    (code) => {
      const dir = mkTempDir();
      expect(
        recordGpuCrashLoopFallback({ userDataDir: dir, appVersion: '3.0.0', crashCount: 3 }),
      ).toBe(true);
      const target = path.join(dir, GPU_RENDERING_POLICY_FILE);
      const realRename = fs.renameSync;
      let shouldFailFirst = true;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
        if (String(from).endsWith('.tmp') && String(to) === target && shouldFailFirst) {
          shouldFailFirst = false;
          throw Object.assign(new Error(code), { code });
        }
        return realRename(from as never, to as never);
      }) as typeof fs.renameSync);
      try {
        expect(
          recordGpuCrashLoopFallback({ userDataDir: dir, appVersion: '3.1.0', crashCount: 5 }),
        ).toBe(true);
        expect(readPersistedGpuRenderingPolicy(dir)).toMatchObject({
          disableHardwareAcceleration: true,
          reason: 'gpu-crash-loop',
          appVersion: '3.1.0',
          crashCount: 5,
        });
        expect(fs.readdirSync(dir)).toEqual([GPU_RENDERING_POLICY_FILE]);
      } finally {
        renameSpy.mockRestore();
      }
    },
  );

  it('recovers persisted policy from .bak when main file is missing and cleans temp on hard failure', () => {
    const dir = mkTempDir();
    expect(
      recordGpuCrashLoopFallback({ userDataDir: dir, appVersion: '3.2.0', crashCount: 3 }),
    ).toBe(true);
    const target = path.join(dir, GPU_RENDERING_POLICY_FILE);
    fs.renameSync(target, `${target}.bak`);
    expect(readPersistedGpuRenderingPolicy(dir)).toMatchObject({
      disableHardwareAcceleration: true,
      reason: 'gpu-crash-loop',
      appVersion: '3.2.0',
      crashCount: 3,
    });
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(`${target}.bak`)).toBe(false);

    const failDir = mkTempDir();
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    });
    try {
      expect(
        recordGpuCrashLoopFallback({ userDataDir: failDir, appVersion: '3.2.0', crashCount: 3 }),
      ).toBe(false);
      expect(fs.readdirSync(failDir)).toEqual([]);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('disables acceleration after an upgrade when Windows briefly locks the previous GPU policy', () => {
    const userDataDir = mkTempDir();
    const target = path.join(userDataDir, GPU_RENDERING_POLICY_FILE);
    expect(recordGpuCrashLoopFallback({ userDataDir, appVersion: '3.0.0', crashCount: 3 })).toBe(true);
    const originalPlatform = process.platform;
    const rename = fs.renameSync;
    let lockedAttempts = 2;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if ((from === target || to === target) && lockedAttempts > 0) {
        lockedAttempts--;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      rename(from, to);
    });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const appVersion = '3.1.0';
      const saved = recordGpuCrashLoopFallback({ userDataDir, appVersion, crashCount: 3 });
      expect(configureGpuRenderingPolicy({
        platform: 'win32', env: {}, userDataDir, appVersion,
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: vi.fn(),
      })).toMatchObject({ hardwareAccelerationDisabled: true, fallbackReason: 'gpu-crash-loop' });
      expect(saved).toBe(true);
      expect(fs.readdirSync(userDataDir)).toEqual([GPU_RENDERING_POLICY_FILE]);
    } finally {
      spy.mockRestore();
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it.each([
    { initial: 'EEXIST', failures: 1, saved: true, attempts: 2, unlocked: false },
    { initial: 'EPERM', failures: 4, saved: true, attempts: 5, unlocked: false },
    { initial: 'EPERM', failures: Infinity, saved: false, attempts: 5, unlocked: true },
  ])('handles backup and rollback after $failures $initial failures', ({ initial, failures, saved, attempts, unlocked }) => {
    const userDataDir = mkTempDir();
    const target = path.join(userDataDir, GPU_RENDERING_POLICY_FILE);
    const previous = { userDataDir, appVersion: '3.0.0', crashCount: 3 };
    expect(recordGpuCrashLoopFallback(previous)).toBe(true);
    const originalPlatform = process.platform;
    const rename = fs.renameSync;
    let replacements = 0;
    let backups = 0;
    let rollbacks = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && ++replacements <= failures) {
        throw Object.assign(new Error(initial), { code: initial });
      }
      if ((from === target && ++backups === 1 && !unlocked) || (from === `${target}.bak` && ++rollbacks === 1)) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      rename(from, to);
    });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(recordGpuCrashLoopFallback({ ...previous, appVersion: '3.1.0' })).toBe(saved);
      expect(replacements).toBe(attempts);
      expect(backups).toBe(unlocked ? 1 : 2);
      expect(rollbacks).toBe(saved ? 0 : 2);
      expect(fs.readdirSync(userDataDir)).toEqual([GPU_RENDERING_POLICY_FILE]);
      expect(readPersistedGpuRenderingPolicy(userDataDir)?.appVersion).toBe(saved ? '3.1.0' : '3.0.0');
    } finally {
      spy.mockRestore();
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('recovers a briefly locked user backup before recording a Windows crash loop', () => {
    const userDataDir = mkTempDir();
    const target = path.join(userDataDir, GPU_RENDERING_POLICY_FILE);
    fs.writeFileSync(`${target}.bak`, JSON.stringify({
      version: 1, disableHardwareAcceleration: false, reason: 'user',
    }));
    const originalPlatform = process.platform;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(recordGpuCrashLoopFallback({ userDataDir, appVersion: '3.1.0', crashCount: 3 })).toBe(false);
      expect(readPersistedGpuRenderingPolicy(userDataDir)?.reason).toBe('user');
    } finally {
      spy.mockRestore();
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('evaluates primary and attached client policy dirs before ready without creating directories', () => {
    const appData = mkTempDir();
    const profileDir = path.join(appData, 'CindyGlobal');
    fs.mkdirSync(profileDir, { recursive: true });

    expect(
      peekAttachedClientDataRoot({
        appDataDir: appData,
        profileDir,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      }),
    ).toBeNull();
    expect(fs.existsSync(path.join(appData, 'CindyClient'))).toBe(false);

    const layout = prepareAttachedClientDataDir({
      appDataDir: appData,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    });
    expect(layout).not.toBeNull();

    const peeked = peekAttachedClientDataRoot({
      appDataDir: appData,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    });
    expect(peeked).toBe(layout!.root);

    const dirs = collectPreReadyGpuPolicyDirs({
      sourceDir: profileDir,
      peekAttachedRoot: (dir, unattendedService) => peekAttachedClientDataRoot({
        appDataDir: appData,
        profileDir: dir,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: !unattendedService,
        ...(unattendedService ? { unattendedService: true as const } : {}),
      }),
    });
    expect(dirs).toEqual([profileDir, layout!.root]);

    const noneCli = createFakeCommandLine();
    const noneDisable = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: noneCli.commandLine,
        disableHardwareAcceleration: noneDisable,
        repairBackup: false,
        userDataDirs: dirs,
        appVersion: '2.0.0',
      }),
    ).toEqual({
      hardwareAccelerationDisabled: false,
      fallbackReason: null,
      skiaGraphiteDisabled: true,
    });
    expect(noneDisable).not.toHaveBeenCalled();
    expect(noneCli.switches.get('disable-features')).toBe('SkiaGraphite');

    fs.writeFileSync(
      path.join(layout!.root, GPU_RENDERING_POLICY_FILE),
      JSON.stringify({
        version: 1,
        disableHardwareAcceleration: true,
        reason: 'user',
        updatedAt: '2026-12-31T00:00:00.000Z',
      }),
      'utf8',
    );
    const attachedOnlyDisable = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: attachedOnlyDisable,
        repairBackup: false,
        userDataDirs: dirs,
        appVersion: '2.0.0',
      }),
    ).toMatchObject({
      hardwareAccelerationDisabled: true,
      fallbackReason: 'user',
      skiaGraphiteDisabled: false,
    });
    expect(attachedOnlyDisable).toHaveBeenCalledTimes(1);

    fs.rmSync(path.join(layout!.root, GPU_RENDERING_POLICY_FILE), { force: true });
    expect(
      recordGpuCrashLoopFallback({ userDataDir: profileDir, appVersion: '2.0.0', crashCount: 3 }),
    ).toBe(true);
    const primaryOnlyDisable = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: primaryOnlyDisable,
        repairBackup: false,
        userDataDirs: dirs,
        appVersion: '2.0.0',
      }),
    ).toMatchObject({
      hardwareAccelerationDisabled: true,
      fallbackReason: 'gpu-crash-loop',
      skiaGraphiteDisabled: false,
    });
    expect(primaryOnlyDisable).toHaveBeenCalledTimes(1);

    fs.writeFileSync(
      path.join(layout!.root, GPU_RENDERING_POLICY_FILE),
      JSON.stringify({
        version: 1,
        disableHardwareAcceleration: true,
        reason: 'user',
        updatedAt: '2026-12-31T00:00:00.000Z',
      }),
      'utf8',
    );
    const userWinsDisable = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: createFakeCommandLine().commandLine,
        disableHardwareAcceleration: userWinsDisable,
        repairBackup: false,
        userDataDirs: dirs,
        appVersion: '2.0.0',
      }),
    ).toMatchObject({
      hardwareAccelerationDisabled: true,
      fallbackReason: 'user',
    });
    expect(userWinsDisable).toHaveBeenCalledTimes(1);
  });

  it('treats corrupt or unreadable policy files across candidate dirs as unset', () => {
    const primaryDir = mkTempDir();
    const attachedDir = mkTempDir();
    fs.writeFileSync(path.join(primaryDir, GPU_RENDERING_POLICY_FILE), '{not-valid-json', 'utf8');
    fs.mkdirSync(path.join(attachedDir, GPU_RENDERING_POLICY_FILE));

    const cli = createFakeCommandLine();
    const disableHa = vi.fn();
    expect(
      configureGpuRenderingPolicy({
        platform: 'darwin',
        env: {},
        commandLine: cli.commandLine,
        disableHardwareAcceleration: disableHa,
        repairBackup: false,
        userDataDirs: [primaryDir, attachedDir],
        appVersion: '2.0.0',
      }),
    ).toEqual({
      hardwareAccelerationDisabled: false,
      fallbackReason: null,
      skiaGraphiteDisabled: true,
    });
    expect(disableHa).not.toHaveBeenCalled();
    expect(cli.switches.get('disable-features')).toBe('SkiaGraphite');
  });

  it('ignores symlinked CindyClient root when peeking attached client dir', () => {
    const appData = mkTempDir();
    const profileDir = path.join(appData, 'CindyGlobal');
    const outside = mkTempDir();
    fs.mkdirSync(profileDir, { recursive: true });
    fs.symlinkSync(
      outside,
      path.join(appData, 'CindyClient'),
      process.platform === 'win32' ? 'junction' : undefined,
    );

    expect(
      peekAttachedClientDataRoot({
        appDataDir: appData,
        profileDir,
        region: 'global',
        platform: process.platform,
        sameDirectoryCutover: process.platform !== 'linux',
        ...(process.platform === 'linux' ? { unattendedService: true as const } : {}),
      }),
    ).toBeNull();
  });
});
