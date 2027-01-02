import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { it, expect, vi } from 'vitest';
import {
  applyAttachedClientElectronPaths, prepareAttachedClientDataDir, resetAttachedClientDataForTest, resolveAttachedServiceProfile,
} from '../../attachedClientDataCore.js';
import { markDeviceRemoved, readGrant, stopRequestPath } from '../../../../../remote-daemon/src/credentials/recovery.js';
import { consumeDesktopStop, hasPendingDesktopStop, reportStartupDesktopStopFailure, startDesktopStandby } from '../standby.js';
import { createDeviceLinkSettingsStore } from '../../device-link/settings-store.js';

const hooks = vi.hoisted(() => ({
  migrate: vi.fn(), busy: false, matches: false, taskRemoved: vi.fn(), attach: vi.fn(), uninstall: vi.fn(), revoke: vi.fn(), send: vi.fn(), attached: false,
  logWarn: vi.fn(), logError: vi.fn(),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: hooks.logWarn, debug: vi.fn(), error: hooks.logError }) }));
vi.mock('../../../../../remote-daemon/src/service/serviceManager.js', () => ({
  uninstallPlatformService: hooks.uninstall, runServiceCommand: vi.fn(),
}));
vi.mock('../../../../../remote-daemon/src/service/macStandby.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../../remote-daemon/src/service/macStandby.js')>(),
  migrateMacStandby: hooks.migrate,
}));
vi.mock('../../../../../remote-daemon/src/service/windowsStandby.js', () => ({
  windowsStandbyRemoved: hooks.taskRemoved,
  rememberWindowsStandby: vi.fn(),
}));
vi.mock('../bridgeCore.js', () => {
  const client = { isDesktopStandby: true, get currentRemoteDesktop() { return hooks.busy ? {} : null; }, get matchesDesktopVersion() { return hooks.matches; }, syncEdgeConfig: hooks.send, disconnect: () => { hooks.attached = false; } };
  return {
    getActiveRemoteDaemonBridge: () => hooks.attached ? client : null,
    syncSettingsToRemoteDaemon: vi.fn(),
    revokeRemoteDaemonEdge: hooks.revoke,
    ensureAndAttachIndependentRemoteDaemon: hooks.attach,
  };
});

it('retains a menu stop across a failed settings write until the desktop switch is turned off', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-stop-'));
  const file = stopRequestPath(path.join(profile, 'remote-desktop-service'));
  const disable = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    preserveUnreadable: false,
  });
  try {
    await store.writeDeviceLinkSetting('remoteDesktopEnabled', true);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'stopped');
    await expect(consumeDesktopStop(profile, disable)).rejects.toThrow('offline');
    store.setRemoteDesktopStopGuard(() => hasPendingDesktopStop(profile));
    expect(hasPendingDesktopStop(profile)).toBe(true);
    expect(store.readDeviceLinkSettings().remoteDesktopEnabled).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
    await consumeDesktopStop(profile, disable);
    await consumeDesktopStop(profile, disable);
    expect(disable).toHaveBeenCalledTimes(2);
    expect(hasPendingDesktopStop(profile)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it.each(['EACCES', 'EIO'] as const)('keeps remote desktop disabled when stop marker check fails with %s after startup write failure', async (errCode) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-stop-err-'));
  const file = stopRequestPath(path.join(profile, 'remote-desktop-service'));
  const disable = vi.fn().mockRejectedValueOnce(new Error('offline'));
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    preserveUnreadable: false,
  });
  try {
    await store.writeDeviceLinkSetting('remoteDesktopEnabled', true);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'stopped');
    await expect(consumeDesktopStop(profile, disable)).rejects.toThrow('offline');
    store.setRemoteDesktopStopGuard(() => hasPendingDesktopStop(profile));

    const origLstat = fs.lstatSync;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((target, ...rest) => {
      if (String(target) === file) {
        throw Object.assign(new Error(`${errCode}: cannot stat stop marker`), { code: errCode });
      }
      return (origLstat as (...args: unknown[]) => fs.Stats)(target, ...rest);
    });
    try {
      expect(hasPendingDesktopStop(profile)).toBe(true);
      expect(store.readDeviceLinkSettings().remoteDesktopEnabled).toBe(false);
    } finally {
      lstatSpy.mockRestore();
    }
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it('only provisions for an authorized desktop, invalidates before account changes, and leaves the service on app exit', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'standby-'));
  const root = path.join(profile, 'remote-desktop-service');
  let owner: string | null | undefined = 'a';
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [] };
  let change = () => {};
  hooks.attach.mockImplementation(async () => { hooks.attached = true; return true; });
  const options: Parameters<typeof startDesktopStandby>[0] = {
    profile, installDir: profile, serviceName: 'cindy',
    scope: () => owner, settings: () => settings,
    config: async () => ({ mode: 'delegated-relay', deviceName: 'test', wsUrl: 'wss://test.invalid', accessToken: 'temporary' }),
    loadIce: async () => ({ kind: 'stun' }), onActivity: vi.fn(),
    onChange: listener => { change = listener; return () => {}; },
  };
  let stop = startDesktopStandby(options);
  try {
    expect(readGrant(root)).toBeNull();
    settings.remoteControlEnabled = false;
    settings.remoteDesktopEnabled = true;
    change();
    await Promise.resolve();
    expect(hooks.attach).not.toHaveBeenCalled();
    settings.remoteControlEnabled = true;
    change();
    await vi.waitFor(() => expect(hooks.send).toHaveBeenCalledOnce());
    const first = readGrant(root);
    expect(first).toBeTruthy();
    expect(hooks.attach).toHaveBeenCalledWith(expect.objectContaining({ registerService: true, desktopStandby: true }));
    owner = 'b';
    change();
    expect(readGrant(root)).toBeNull();
    await vi.waitFor(() => expect(hooks.send).toHaveBeenCalledTimes(2));
    expect(readGrant(root)?.id).not.toBe(first?.id);
    expect(hooks.revoke).toHaveBeenCalledOnce();
    owner = null;
    change();
    expect(readGrant(root)).toBeNull();
    await vi.waitFor(() => expect(hooks.uninstall).toHaveBeenCalledTimes(2));
    stop();
    owner = 'c';
    stop = startDesktopStandby(options);
    await vi.waitFor(() => expect(hooks.send).toHaveBeenCalledTimes(3));
    stop();
    expect(readGrant(root)).toBeTruthy();
    expect(hooks.uninstall).toHaveBeenCalledTimes(2);
    const beforeRestart = readGrant(root)!;
    owner = undefined;
    stop = startDesktopStandby(options);
    expect(readGrant(root)).toEqual(beforeRestart);
    owner = 'c';
    change();
    await vi.waitFor(() => expect(hooks.send).toHaveBeenCalledTimes(4));
    expect(readGrant(root)).toEqual(beforeRestart);
    markDeviceRemoved(root, beforeRestart);
    change();
    await vi.waitFor(() => expect(hooks.uninstall).toHaveBeenCalledTimes(3));
    stop();
    stop = startDesktopStandby(options);
    change();
    await Promise.resolve();
    expect(readGrant(root)).toBeNull();
    expect(hooks.send).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it('respects a removed standby task across retries and restarts until desktop sharing is re-enabled', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'standby-removed-'));
  const root = path.join(profile, 'remote-desktop-service');
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] };
  let change = () => {};
  vi.clearAllMocks();
  hooks.attached = false;
  hooks.attach.mockImplementation(async () => { hooks.attached = true; return true; });
  const options: Parameters<typeof startDesktopStandby>[0] = {
    profile, installDir: profile, serviceName: 'cindycn', scope: () => 'owner', settings: () => settings,
    config: async () => null, loadIce: async () => ({ kind: 'stun' }), onActivity: vi.fn(),
    onChange: listener => { change = listener; return () => {}; },
  };
  vi.useFakeTimers();
  let stop = startDesktopStandby(options);
  try {
    await vi.advanceTimersByTimeAsync(10000);
    expect(hooks.attach).toHaveBeenCalledOnce();
    expect(hooks.taskRemoved).not.toHaveBeenCalled();
    const grant = readGrant(root);
    hooks.attached = false;
    hooks.taskRemoved.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(readGrant(root)).toEqual(grant);
    expect(hooks.attach).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30000);
    expect(readGrant(root)).toBeNull();
    expect(hooks.taskRemoved).toHaveBeenCalledTimes(2);
    stop();
    stop = startDesktopStandby(options);
    await vi.advanceTimersByTimeAsync(20000);
    expect(hooks.attach).toHaveBeenCalledOnce();
    settings.remoteDesktopEnabled = false;
    change();
    settings.remoteDesktopEnabled = true;
    change();
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.attach).toHaveBeenCalledTimes(2);
    expect(readGrant(root)?.id).not.toBe(grant?.id);
  } finally {
    stop();
    hooks.attached = false;
    vi.useRealTimers();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it('is finished only after a stop request is saved, and tells an attach in progress that it has stopped', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'standby-closing-'));
  const file = stopRequestPath(path.join(profile, 'remote-desktop-service'));
  const saving = Promise.withResolvers<void>();
  const attaching = Promise.withResolvers<boolean>();
  const options: Parameters<typeof startDesktopStandby>[0] = {
    profile, installDir: profile, serviceName: 'cindy', scope: () => 'owner',
    settings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    config: async () => null, disableDesktop: () => saving.promise, loadIce: async () => ({ kind: 'stun' }),
    onActivity: vi.fn(), onChange: () => () => {},
  };
  const settledBy = async (stop: ReturnType<typeof startDesktopStandby>, finish: () => void) => {
    let settled = false;
    const done = stop.settled().then(() => { settled = true; });
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await done;
  };
  vi.clearAllMocks();
  hooks.attached = false;
  try {
    const attach = startDesktopStandby(options);
    hooks.attach.mockImplementation(() => attaching.promise);
    await vi.waitFor(() => expect(hooks.attach).toHaveBeenCalledOnce());
    const { stopped } = hooks.attach.mock.calls[0]![0] as { stopped: () => boolean };
    expect(stopped()).toBe(false);
    attach();
    expect(stopped()).toBe(true);
    await settledBy(attach, () => attaching.resolve(false));

    fs.writeFileSync(file, 'stopped');
    const stopping = startDesktopStandby(options);
    stopping();
    await settledBy(stopping, () => saving.resolve());
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it('consumes only the original profile stop request after client isolation', async () => {
  const appDataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'attached-stop-')));
  try {
    const profileDir = path.join(appDataDir, 'Cindy');
    fs.mkdirSync(profileDir);
    const layout = prepareAttachedClientDataDir({
      appDataDir, profileDir, region: 'global', platform: 'darwin', sameDirectoryCutover: true,
    })!;
    let userData = profileDir;
    applyAttachedClientElectronPaths({ setPath(name, value) { if (name === 'userData') userData = value; } }, layout);
    const requests = [profileDir, userData].map(dir => {
      const file = stopRequestPath(path.join(dir, 'remote-desktop-service'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'stopped');
      return file;
    });
    const disable = vi.fn().mockRejectedValueOnce(new Error('retired')).mockResolvedValue(undefined);
    const consume = () => consumeDesktopStop(resolveAttachedServiceProfile(userData), disable);
    await expect(consume()).rejects.toThrow('retired');
    expect(requests.map(file => fs.existsSync(file))).toEqual([true, true]);
    await consume();
    await consume();
    expect(disable).toHaveBeenCalledTimes(2);
    expect(requests.map(file => fs.existsSync(file))).toEqual([false, true]);
  } finally {
    resetAttachedClientDataForTest();
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

it('checks macOS permissions once after an idle migration and skips repeated checks while attached', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'standby-migration-'));
  vi.stubGlobal('process', { ...process, platform: 'darwin', getuid: () => 501 });
  vi.useFakeTimers();
  const ready = vi.fn();
  hooks.attached = true;
  hooks.matches = false;
  hooks.migrate.mockResolvedValueOnce('retry').mockImplementationOnce(async () => {
    hooks.attached = false;
    return 'restarted';
  }).mockResolvedValue('current');
  hooks.taskRemoved.mockResolvedValue(false);
  hooks.attach.mockImplementation(async () => { hooks.attached = true; return true; });
  const stop = startDesktopStandby({
    profile, installDir: profile, serviceName: 'cindycn', scope: () => 'a',
    settings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    config: async () => null, loadIce: async () => ({ kind: 'stun' }), onActivity: vi.fn(),
    onMacStandbyReady: ready, onChange: () => () => {},
  });
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(hooks.migrate).not.toHaveBeenCalled();
    hooks.matches = true;
    hooks.busy = true;
    await vi.advanceTimersByTimeAsync(10000);
    expect(hooks.migrate).not.toHaveBeenCalled();
    hooks.busy = false;
    await vi.advanceTimersByTimeAsync(20000);
    expect(hooks.migrate).toHaveBeenCalledTimes(2);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(90000);
    expect(hooks.migrate).toHaveBeenCalledTimes(3);
    expect(ready).toHaveBeenCalledOnce();
  } finally {
    stop();
    hooks.matches = false;
    hooks.busy = false;
    hooks.attached = false;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it('logs write-lock timeout once without duplicate startup warning and keeps stop guard active', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-stop-lock-'));
  const stopFile = stopRequestPath(path.join(profile, 'remote-desktop-service'));
  const lockFile = path.join(profile, 'device-link-settings.json.lock');
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    preserveUnreadable: false,
  });
  vi.clearAllMocks();
  try {
    await store.writeDeviceLinkSetting('remoteDesktopEnabled', true);
    fs.mkdirSync(path.dirname(stopFile), { recursive: true });
    fs.writeFileSync(stopFile, 'stopped');
    fs.writeFileSync(lockFile, '99999');

    vi.useFakeTimers();
    const startup = consumeDesktopStop(profile, () => store.writeDeviceLinkSetting('remoteDesktopEnabled', false)).catch((error) => {
      store.setRemoteDesktopStopGuard(() => hasPendingDesktopStop(profile));
      reportStartupDesktopStopFailure(error);
    });
    await vi.advanceTimersByTimeAsync(6_000);
    const activeLockAt = new Date(Date.now());
    fs.utimesSync(lockFile, activeLockAt, activeLockAt);
    await vi.advanceTimersByTimeAsync(7_000);
    await startup;

    expect(hooks.logError).toHaveBeenCalledTimes(1);
    expect(hooks.logError).toHaveBeenCalledWith(
      'device-link settings write lock unavailable, refusing unlocked write',
      { key: 'remoteDesktopEnabled' },
    );
    expect(hooks.logWarn).not.toHaveBeenCalled();
    expect(fs.existsSync(stopFile)).toBe(true);
    expect(store.readDeviceLinkSettings().remoteDesktopEnabled).toBe(false);
  } finally {
    vi.useRealTimers();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it('logs a single startup warning with error code on disk write failure and keeps stop guard active', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-stop-disk-'));
  const stopFile = stopRequestPath(path.join(profile, 'remote-desktop-service'));
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    preserveUnreadable: false,
  });
  vi.clearAllMocks();
  try {
    await store.writeDeviceLinkSetting('remoteDesktopEnabled', true);
    fs.mkdirSync(path.dirname(stopFile), { recursive: true });
    fs.writeFileSync(stopFile, 'stopped');

    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    try {
      await consumeDesktopStop(profile, () => store.writeDeviceLinkSetting('remoteDesktopEnabled', false)).catch((error) => {
        store.setRemoteDesktopStopGuard(() => hasPendingDesktopStop(profile));
        reportStartupDesktopStopFailure(error);
      });
    } finally {
      writeSpy.mockRestore();
    }

    expect(hooks.logError).not.toHaveBeenCalled();
    expect(hooks.logWarn).toHaveBeenCalledTimes(1);
    expect(hooks.logWarn).toHaveBeenCalledWith(
      'could not save desktop stop request during startup',
      { code: 'ENOSPC' },
    );
    expect(fs.existsSync(stopFile)).toBe(true);
    expect(store.readDeviceLinkSettings().remoteDesktopEnabled).toBe(false);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
