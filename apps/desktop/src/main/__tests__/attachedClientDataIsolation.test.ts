import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  prepareAttachedClientDataDir,
  readAttachedFallbackJson,
  resetAttachedClientDataForTest,
  resolveBusinessUserDataDir,
  resolveExistingAttachedClientDataRoot,
} from '../attachedClientDataCore.js';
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
    expect(layout!.root).toBe(path.join(appDataDir, ATTACHED_CLIENT_DATA_PARENT, `global-${layout!.scope.slice(0, 16)}`));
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

  it('peeks existing attached client root read-only without creating directories and fails closed on symlinks', () => {
    const root = mkRoot('cindy-g3-peek-');
    const appDataDir = path.join(root, 'appData');
    const profileDir = path.join(appDataDir, 'Cindy');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const platform = process.platform === 'linux' ? 'darwin' : process.platform;

    expect(resolveExistingAttachedClientDataRoot({
      appDataDir,
      profileDir,
      region: 'global',
      platform,
      sameDirectoryCutover: true,
    })).toBeNull();
    expect(existsSync(path.join(appDataDir, ATTACHED_CLIENT_DATA_PARENT))).toBe(false);

    const prepared = prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform,
      sameDirectoryCutover: true,
    })!;
    expect(resolveExistingAttachedClientDataRoot({
      appDataDir,
      profileDir,
      region: 'global',
      platform,
      sameDirectoryCutover: true,
    })).toBe(prepared.root);

    rmSync(prepared.root, { recursive: true, force: true });
    symlinkSync(profileDir, prepared.root, directoryLink);
    expect(resolveExistingAttachedClientDataRoot({
      appDataDir,
      profileDir,
      region: 'global',
      platform,
      sameDirectoryCutover: true,
    })).toBeNull();
  });
});
