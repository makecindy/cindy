import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  configureGpuRenderingPolicy,
  createGpuCrashTracker,
  GPU_RENDERING_POLICY_FILE,
  isHardwareAccelerationDisabled,
  readPersistedGpuRenderingPolicy,
  recordGpuCrashLoopFallback,
  resetActiveGpuRenderingPolicyForTest,
} from '../gpuRenderingPolicy.js';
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

  it('resolves primary isolated policy before fallback profile directory and stops at first valid policy without writing', () => {
    const sourceDir = mkTempDir();
    const clientDir = mkTempDir();
    const disableHardwareAcceleration = vi.fn();
    const commandLine = { appendSwitch: vi.fn(), getSwitchValue: () => '' };

    fs.writeFileSync(
      path.join(sourceDir, GPU_RENDERING_POLICY_FILE),
      JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'user', updatedAt: '2026-12-15T00:00:00Z' }),
    );
    const fromFallback = configureGpuRenderingPolicy({
      repairBackup: false,
      platform: 'linux',
      env: {},
      commandLine,
      disableHardwareAcceleration,
      userDataDir: clientDir,
      fallbackUserDataDirs: [sourceDir],
      appVersion: '3.2.0',
    });
    expect(fromFallback).toMatchObject({ hardwareAccelerationDisabled: true, fallbackReason: 'user' });
    expect(disableHardwareAcceleration).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(clientDir)).toEqual([]);

    disableHardwareAcceleration.mockClear();
    fs.writeFileSync(
      path.join(clientDir, GPU_RENDERING_POLICY_FILE),
      JSON.stringify({ version: 1, disableHardwareAcceleration: false, reason: 'user', updatedAt: '2026-12-15T01:00:00Z' }),
    );
    const overriddenByClient = configureGpuRenderingPolicy({
      repairBackup: false,
      platform: 'linux',
      env: {},
      commandLine,
      disableHardwareAcceleration,
      userDataDir: clientDir,
      fallbackUserDataDirs: [sourceDir],
      appVersion: '3.2.0',
    });
    expect(overriddenByClient).toMatchObject({ hardwareAccelerationDisabled: false, fallbackReason: null });
    expect(disableHardwareAcceleration).not.toHaveBeenCalled();

    expect(
      recordGpuCrashLoopFallback({ userDataDir: clientDir, appVersion: '3.2.0', crashCount: 3 }),
    ).toBe(false);
    fs.writeFileSync(
      path.join(clientDir, GPU_RENDERING_POLICY_FILE),
      JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'gpu-crash-loop', appVersion: '3.2.0', crashCount: 3, updatedAt: '2026-12-15T02:00:00Z' }),
    );
    const fromClientCrashLoop = configureGpuRenderingPolicy({
      repairBackup: false,
      platform: 'linux',
      env: {},
      commandLine,
      disableHardwareAcceleration,
      userDataDir: clientDir,
      fallbackUserDataDirs: [sourceDir],
      appVersion: '3.2.0',
    });
    expect(fromClientCrashLoop).toMatchObject({ hardwareAccelerationDisabled: true, fallbackReason: 'gpu-crash-loop' });
    expect(disableHardwareAcceleration).toHaveBeenCalledTimes(1);

    disableHardwareAcceleration.mockClear();
    const expiredCrashLoopFallsBackToProfileUser = configureGpuRenderingPolicy({
      repairBackup: false,
      platform: 'linux',
      env: {},
      commandLine,
      disableHardwareAcceleration,
      userDataDir: clientDir,
      fallbackUserDataDirs: [sourceDir],
      appVersion: '3.3.0',
    });
    expect(expiredCrashLoopFallsBackToProfileUser).toMatchObject({
      hardwareAccelerationDisabled: true,
      fallbackReason: 'user',
    });
    expect(disableHardwareAcceleration).toHaveBeenCalledTimes(1);
  });
});
