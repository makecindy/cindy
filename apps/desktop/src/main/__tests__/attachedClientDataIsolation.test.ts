import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import {
  ATTACHED_CLIENT_DATA_PARENT,
  acquireScopedSingleInstanceLock,
  applyAttachedClientElectronPaths,
  flushAttachedClientStorageSafely,
  getActiveAttachedClientData,
  isIsolatedClientWriteTarget,
  isPathInsideForbiddenProfile,
  peekAttachedClientDataRoot,
  prepareAttachedClientDataDir,
  readAttachedFallbackJson,
  renameClientDataAfterLock,
  resetAttachedClientDataForTest,
  resolveBusinessUserDataDir,
} from '../attachedClientDataCore.js';
import { recoveryStage } from '../handoverFailureCore.js';
import { authenticatedClientSingleton, recordedCutoverScope } from '../host-cutover-launch.js';
import { runSingleInstanceStartupGate } from '../singleInstanceStartupGate.js';
import { attachUnattendedDesktop } from '../unattendedDesktop.js';
import { serviceIdentity } from '../unattendedHostCore.js';
import { startMainCompileCache, type MainCompileCacheRuntime } from '../mainCompileCache.js';

const tempRoots: string[] = [];

function mkRoot(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  resetAttachedClientDataForTest();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('attachedClientDataCore', () => {
  it('isolates attached same-directory client data outside the business profile root on darwin and win32', () => {
    const root = mkRoot('cindy-g3-unit-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(profileDir, 'settings.json'), JSON.stringify({ theme: 'dark' }));

    const layout = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: process.platform === 'linux' ? 'darwin' : process.platform,
      sameDirectoryCutover: true,
    });
    expect(layout).not.toBeNull();
    expect(layout!.profileDir).toBe(profileDir);
    expect(layout!.root).toBe(path.join(appDataDir, ATTACHED_CLIENT_DATA_PARENT, `global-${recordedCutoverScope(profileDir).slice(0, 16)}`));
    expect(layout!.sessionDataDir).toBe(path.join(layout!.root, 'session'));
    expect(layout!.crashDumpsDir).toBe(path.join(layout!.root, 'Crashpad'));
    expect(existsSync(path.join(layout!.root, 'settings.json'))).toBe(false);

    const again = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: process.platform === 'linux' ? 'darwin' : process.platform,
      sameDirectoryCutover: true,
    });
    expect(again?.root).toBe(layout!.root);
  });

  function savedUnderPreviousName() {
    const root = mkRoot('cindy-g3-renamed-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(root, '.cindy-host-unattended', 'global', 'profile');
    mkdirSync(appDataDir, { mode: 0o700 });
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const input = {
      appDataDir, profileDir, region: 'global' as const, platform: process.platform, sameDirectoryCutover: false,
      unattendedService: true as const,
    };
    const open = () => prepareAttachedClientDataDir(input)!;
    const first = open();
    expect(first.firstServiceConnection).toBe(true);
    const parent = path.join(appDataDir, ATTACHED_CLIENT_DATA_PARENT);
    const previous = path.join(parent, `global-${first.scope.slice(0, 16)}`);
    writeFileSync(path.join(first.root, 'Preferences'), 'saved');
    renameSync(first.root, previous);
    const saved = (directory: string) => readFileSync(path.join(directory, 'Preferences'), 'utf8');
    const start = (layout: ReturnType<typeof open>, windowHoldsLock: boolean) => {
      const events: string[] = [];
      const gate = runSingleInstanceStartupGate({
        shouldRequestLock: true,
        isPackaged: true,
        acquireLock: () => !windowHoldsLock,
        restartAfterLock: () => renameClientDataAfterLock(layout, true),
        onLockAcquired: () => events.push('window'),
        onLockRejected: () => events.push('rejected'),
        initStartupDiagnostics: () => {},
        shouldDeliverVersionOpenEvents: () => false,
        deliverVersionOpenEvents: () => {},
        runColdStartLaunchAction: () => {},
        registerPackagedOsIntegrations: () => {},
      });
      return { events, opensWindow: gate.canRunPrimaryLifecycle };
    };
    return { home: root, input, open, parent, previous, stable: first.root, saved, start };
  }

  it('leaves the window data in place while an older window still holds the lock', () => {
    const f = savedUnderPreviousName();
    expect(peekAttachedClientDataRoot(f.input)).toBe(f.previous);
    const layout = f.open();
    expect(layout.root).toBe(f.previous);
    expect(layout.sessionDataDir).toBe(path.join(f.previous, 'session'));
    expect(layout.firstServiceConnection).toBeUndefined();
    expect(f.start(layout, true)).toEqual({ events: ['rejected'], opensWindow: false });
    expect(readdirSync(f.parent)).toEqual([path.basename(f.previous)]);
    expect(f.saved(f.previous)).toBe('saved');
  });

  it.skipIf(process.platform === 'win32')('leaves the window data in place when the service runs another version', async () => {
    const f = savedUnderPreviousName();
    const layout = f.open();
    const env = {};
    const service = serviceIdentity(process.platform, { uid: process.getuid!(), username: 'test', homedir: f.home }, 'global', '');
    expect(service.profile).toBe(f.input.profileDir);
    const release = { version: '0.1.216', commit: 'c'.repeat(40), region: 'global' as const };
    for (const [name, value] of Object.entries({
      '.service-key-check': 'enrolled', 'host-api-token': 'token',
      'host-endpoint.json': JSON.stringify({ ...release, instanceId: 'a', pid: 1, baseUrl: 'http://127.0.0.1:1' }),
    })) writeFileSync(path.join(service.profile, name), value, { mode: 0o600 });
    const refused = await attachUnattendedDesktop(service, { ...release, version: '0.1.217' }, env).catch((error: unknown) => error);
    expect(recoveryStage(refused)).toBe('UPDATE');
    expect(renameClientDataAfterLock(layout, authenticatedClientSingleton(f.input.profileDir, env) !== undefined)).toBe(false);
    expect(readdirSync(f.parent)).toEqual([path.basename(f.previous)]);
    expect(f.open().root).toBe(f.previous);
    expect(f.saved(f.previous)).toBe('saved');
  });

  it('renames the window data once the service is verified and no other window is open, then restarts', () => {
    const f = savedUnderPreviousName();
    mkdirSync(path.join(f.parent, 'global-0123456789abcdef'), { mode: 0o700 });
    expect(f.start(f.open(), false)).toEqual({ events: [], opensWindow: false });

    const restarted = f.open();
    expect(peekAttachedClientDataRoot(f.input)).toBe(f.stable);
    expect(restarted.root).toBe(f.stable);
    expect(restarted.firstServiceConnection).toBeUndefined();
    expect(f.saved(restarted.root)).toBe('saved');
    expect(readdirSync(f.parent).sort()).toEqual([path.basename(f.stable), 'global-0123456789abcdef'].sort());
    expect(f.start(restarted, false)).toEqual({ events: ['window'], opensWindow: true });

    mkdirSync(f.previous, { mode: 0o700 });
    writeFileSync(path.join(f.previous, 'Preferences'), 'older');
    expect(f.start(f.open(), false)).toEqual({ events: ['window'], opensWindow: true });
    expect(f.saved(f.open().root)).toBe('saved');
    expect(f.saved(f.previous)).toBe('older');
  });

  it('restarts without touching the window data when another start renamed it first', () => {
    const f = savedUnderPreviousName();
    const [late, first] = [f.open(), f.open()];
    expect(f.start(first, false).opensWindow).toBe(false);
    expect(f.start(late, false)).toEqual({ events: [], opensWindow: false });
    expect(f.open().root).toBe(f.stable);
    expect(f.saved(f.stable)).toBe('saved');
  });

  it.runIf(typeof process.getuid === 'function' && process.getuid() !== 0)('keeps working from the previous name when the rename fails', () => {
    const f = savedUnderPreviousName();
    const layout = f.open();
    chmodSync(f.parent, 0o500);
    try {
      expect(f.start(layout, false)).toEqual({ events: ['window'], opensWindow: true });
      expect(f.saved(layout.root)).toBe('saved');
    } finally {
      chmodSync(f.parent, 0o700);
    }
  });

  it('returns null for non-managed mode and Linux cutover without touching paths', () => {
    const root = mkRoot('cindy-g3-nonmanaged-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    expect(prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: false,
    })).toBeNull();

    expect(prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'linux',
      sameDirectoryCutover: true,
    })).toBeNull();

    expect(resolveBusinessUserDataDir(profileDir)).toBe(profileDir);
    expect(isIsolatedClientWriteTarget(profileDir)).toBe(true);
  });

  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

  it('fails closed on symlinked or profile-contained client directories', () => {
    const root = mkRoot('cindy-g3-escape-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    expect(() => prepareAttachedClientDataDir({
      appDataDir: profileDir,
      profileDir,
      region: 'global',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      sameDirectoryCutover: true,
    })).toThrow(AdmissionError);

    symlinkSync(profileDir, path.join(appDataDir, ATTACHED_CLIENT_DATA_PARENT), directoryLink);
    expect(() => prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      sameDirectoryCutover: true,
    })).toThrow(AdmissionError);
  });

  function sessionFixture() {
    const root = mkRoot('cindy-g3-perm-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const prepare = () => prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'cn',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      sameDirectoryCutover: true,
    })!;
    return { profileDir, prepare, first: prepare() };
  }

  it('rejects a session directory linked to the business profile', () => {
    const { profileDir, prepare, first } = sessionFixture();
    rmSync(first.sessionDataDir, { recursive: true, force: true });
    symlinkSync(profileDir, first.sessionDataDir, directoryLink);
    expect(prepare).toThrow(AdmissionError);
  });

  it.runIf(typeof process.getuid === 'function')('rejects a group-writable client root on POSIX', () => {
    const { prepare, first } = sessionFixture();
    chmodSync(first.root, 0o777);
    try {
      expect(prepare).toThrow(AdmissionError);
    } finally {
      chmodSync(first.root, 0o700);
    }
  });

  it('keeps single-instance lock scoped to host-client-singleton while restoring isolated userData and sessionData', () => {
    const root = mkRoot('cindy-g3-lock-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    const lockScopeDir = path.join(profileDir, 'host-client-singleton');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    const layout = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;

    const paths: Record<string, string> = { userData: profileDir, sessionData: profileDir, crashDumps: profileDir };
    const appPaths = {
      getPath: (name: 'userData' | 'sessionData') => paths[name],
      setPath: (name: string, value: string) => {
        paths[name] = value;
        if (name === 'userData') paths.sessionData = value;
      },
    };

    applyAttachedClientElectronPaths(appPaths, layout);
    expect(getActiveAttachedClientData()).toBe(layout);
    expect(paths.userData).toBe(layout.root);
    expect(paths.sessionData).toBe(layout.sessionDataDir);
    expect(paths.crashDumps).toBe(layout.crashDumpsDir);
    expect(resolveBusinessUserDataDir(paths.userData)).toBe(profileDir);

    let seenDuringLock = '';
    const acquired = acquireScopedSingleInstanceLock({
      appPaths,
      lockScopeDir,
      ensureDir: (dir) => mkdirSync(dir, { recursive: true }),
      requestLock: () => {
        seenDuringLock = paths.userData;
        return true;
      },
    });
    expect(acquired).toBe(true);
    expect(seenDuringLock).toBe(lockScopeDir);
    expect(paths.userData).toBe(layout.root);
    expect(paths.sessionData).toBe(layout.sessionDataDir);

    expect(() => acquireScopedSingleInstanceLock({
      appPaths,
      lockScopeDir,
      requestLock: () => {
        throw new Error('lock-failed');
      },
    })).toThrow('lock-failed');
    expect(paths.userData).toBe(layout.root);
    expect(paths.sessionData).toBe(layout.sessionDataDir);
  });

  it('guards flushStorageData and read-only theme fallback without writing or copying into profileDir', () => {
    const root = mkRoot('cindy-g3-flush-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(profileDir, 'window-theme-mode.json'), JSON.stringify({ mode: 'dark', familyId: 'cindy' }));

    const layout = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;

    const flush = vi.fn();
    expect(flushAttachedClientStorageSafely({
      flushStorageData: flush,
      sessionDataDir: () => layout.sessionDataDir,
      layout,
    })).toEqual({ flushed: true });
    expect(flush).toHaveBeenCalledTimes(1);

    expect(flushAttachedClientStorageSafely({
      flushStorageData: flush,
      sessionDataDir: () => profileDir,
      layout,
    })).toEqual({ flushed: false, reason: 'unisolated-session-data' });
    expect(flush).toHaveBeenCalledTimes(1);

    const clientThemeFile = path.join(layout.root, 'window-theme-mode.json');
    expect(readAttachedFallbackJson(clientThemeFile, 'window-theme-mode.json', 4096, layout)).toEqual({
      mode: 'dark',
      familyId: 'cindy',
    });
    expect(existsSync(clientThemeFile)).toBe(false);
    expect(isIsolatedClientWriteTarget(layout.root, layout)).toBe(true);
    expect(isIsolatedClientWriteTarget(profileDir, layout)).toBe(false);
  });

  it('refuses mainCompileCache writes and pruning inside forbiddenProfileDir while allowing isolated clientDataDir', async () => {
    const root = mkRoot('cindy-g3-compile-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(path.join(profileDir, 'main-compile-cache', 'packaged', 'old-build'), { recursive: true });

    const layout = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'win32',
      sameDirectoryCutover: true,
    })!;

    const enabled: string[] = [];
    let flushes = 0;
    const runtime: MainCompileCacheRuntime = {
      enableCompileCache: (directory) => {
        enabled.push(directory);
        return { status: constants.compileCacheStatus.ENABLED };
      },
      flushCompileCache: () => {
        flushes += 1;
      },
      getCompileCacheDir: () => undefined,
      realpath: (target) => target,
    };

    const blocked = startMainCompileCache({
      userDataDir: profileDir,
      forbiddenProfileDir: profileDir,
      buildId: '1.0.0-abc',
      isPackaged: true,
      platform: 'win32',
      resourcesPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Cindy\\resources',
      homeDir: 'C:\\Users\\me',
    }, runtime);
    blocked.flush();
    await blocked.pruneUnused();
    expect(blocked.status).toBe('not-allowed');
    expect(enabled).toEqual([]);
    expect(flushes).toBe(0);
    expect(existsSync(path.join(profileDir, 'main-compile-cache', 'packaged', 'old-build'))).toBe(true);

    const allowed = startMainCompileCache({
      userDataDir: layout.root,
      forbiddenProfileDir: profileDir,
      buildId: '1.0.0-abc',
      isPackaged: true,
      platform: 'win32',
      resourcesPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Cindy\\resources',
      homeDir: 'C:\\Users\\me',
    }, runtime);
    allowed.flush();
    await allowed.pruneUnused();
    expect(allowed.status).toBe('enabled');
    expect(enabled).toEqual([path.join(layout.root, 'main-compile-cache', 'packaged', '1.0.0-abc')]);
    expect(flushes).toBe(1);
    expect(isPathInsideForbiddenProfile(path.join(profileDir, 'main-compile-cache'), profileDir, 'win32', (v) => v)).toBe(true);
  });
});
