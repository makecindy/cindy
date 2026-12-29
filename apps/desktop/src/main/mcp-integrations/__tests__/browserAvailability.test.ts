import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBrowserBackendSettingsStore } from '../../browser-backend-settings-store.js';
import { createUserRecipeLoader } from '../../browser-recipes/loader.js';
import { createUserRecipeWriter } from '../../browser-recipes/writer.js';
import { createBrowserRuntime } from '../browser.js';
import { ExternalChromeBackend } from '../browser-backend/external-chrome-backend.js';
import {
  detectSnapBrowserExecutable,
  extractBrowserAvailability,
  isSnapBrowserPath,
  resolveBrowserAvailability,
} from '../browser-availability.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

it('rejects failed runtime status but reports a successful probe with no executable as missing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-browser-status-'));
  tempDirs.push(dir);
  const loader = createUserRecipeLoader(() => dir);
  const runtime = createBrowserRuntime({
    tempDir: () => dir,
    customBrowserStore: null,
    deviceName: () => 'Test',
    settings: createBrowserBackendSettingsStore(() => dir),
    recipes: { ...loader, ...createUserRecipeWriter({ userRecipesDir: loader.userRecipesDir, openPath: vi.fn() }) },
    secretIo: { readStrict: () => null, write: () => true },
    createEmbeddedBackend: () => { throw new Error('unexpected embedded backend'); },
  });
  const call = vi.spyOn(ExternalChromeBackend.prototype, 'call')
    .mockResolvedValueOnce({ action: 'status', ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE', message: 'private detail' })
    .mockResolvedValueOnce({ action: 'status', ok: true, data: { running: false, detectedExecutablePath: null } });
  try {
    await expect(runtime.getBrowserAvailability()).rejects.toThrow(/^BROWSER_STATUS_FAILED$/);
    await expect(runtime.getBrowserAvailability()).resolves.toEqual({
      detected: false, browserKind: null, executablePath: null,
    });
  } finally {
    call.mockRestore();
    await runtime.disposeBrowserRuntime();
  }
});

describe('extractBrowserAvailability', () => {
  it('reports detected when the runtime status carries an executable path', () => {
    const result = extractBrowserAvailability({
      detectedBrowser: 'chrome',
      detectedExecutablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    expect(result).toEqual({
      detected: true,
      browserKind: 'chrome',
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
  });

  it('reports not detected when no executable path is present', () => {
    expect(extractBrowserAvailability({ detectedBrowser: null, detectedExecutablePath: null })).toEqual({
      detected: false,
      browserKind: null,
      executablePath: null,
    });
  });

  it('treats empty strings as not detected', () => {
    expect(extractBrowserAvailability({ detectedBrowser: '', detectedExecutablePath: '' })).toEqual({
      detected: false,
      browserKind: null,
      executablePath: null,
    });
  });

  it('tolerates missing / malformed status payloads', () => {
    expect(extractBrowserAvailability(undefined).detected).toBe(false);
    expect(extractBrowserAvailability(null).detected).toBe(false);
    expect(extractBrowserAvailability({}).detected).toBe(false);
    expect(extractBrowserAvailability({ detectedExecutablePath: 123 }).detected).toBe(false);
  });
});

describe('Snap browser detection', () => {
  it('recognizes direct Snap executable paths', () => {
    expect(isSnapBrowserPath('/snap/bin/chromium')).toBe(true);
    expect(isSnapBrowserPath('/snap/bin/brave')).toBe(true);
    expect(isSnapBrowserPath('/var/lib/snapd/snap/bin/chromium')).toBe(true);
    expect(isSnapBrowserPath('/usr/bin/snap')).toBe(true);
    expect(isSnapBrowserPath('/usr/bin/google-chrome')).toBe(false);
    expect(isSnapBrowserPath('/usr/bin/chromium')).toBe(false);
    expect(isSnapBrowserPath(null)).toBe(false);
  });

  it('detects direct Snap paths, Snap symlinks, and Ubuntu wrapper scripts on Linux', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-snap-browser-'));
    tempDirs.push(dir);

    const wrapperPath = path.join(dir, 'chromium-browser');
    await writeFile(wrapperPath, '#!/bin/sh\nexec /snap/bin/chromium "$@"\n', 'utf8');

    const snapRunWrapper = path.join(dir, 'chromium');
    await writeFile(snapRunWrapper, '#!/usr/bin/env bash\nexec snap run chromium "$@"\n', 'utf8');

    const nativeWrapper = path.join(dir, 'chromium-native');
    await writeFile(
      nativeWrapper,
      '#!/bin/sh\n# Ubuntu sometimes uses /snap/bin/chromium, not here\nexec /usr/lib/chromium/chromium "$@"\n',
      'utf8',
    );

    const elfPath = path.join(dir, 'google-chrome');
    await writeFile(
      elfPath,
      Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), Buffer.from('/snap/bin/chromium')]),
    );

    expect(await detectSnapBrowserExecutable('/snap/bin/chromium', { platform: 'linux' })).toBe(true);
    expect(await detectSnapBrowserExecutable(wrapperPath, { platform: 'linux' })).toBe(true);
    expect(await detectSnapBrowserExecutable(snapRunWrapper, { platform: 'linux' })).toBe(true);
    expect(await detectSnapBrowserExecutable(nativeWrapper, { platform: 'linux' })).toBe(false);
    expect(await detectSnapBrowserExecutable(elfPath, { platform: 'linux' })).toBe(false);
    expect(
      await detectSnapBrowserExecutable('/usr/local/bin/chromium', {
        platform: 'linux',
        realpath: async () => '/snap/bin/chromium',
      }),
    ).toBe(true);
    expect(await detectSnapBrowserExecutable('/snap/bin/chromium', { platform: 'darwin' })).toBe(false);
  });

  it('resolves real filesystem symlinks to Snap wrapper scripts when host supports symlinks', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-snap-symlink-'));
    tempDirs.push(dir);

    const wrapperPath = path.join(dir, 'chromium-browser');
    await writeFile(wrapperPath, '#!/bin/sh\nexec /snap/bin/chromium "$@"\n', 'utf8');
    const linkPath = path.join(dir, 'chromium-link');

    try {
      await symlink(wrapperPath, linkPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') return;
      throw error;
    }

    expect(await detectSnapBrowserExecutable(linkPath, { platform: 'linux' })).toBe(true);
  });

  it('sets snapPackaged only when Linux external browser resolves to Snap', async () => {
    const snapResult = await resolveBrowserAvailability(
      { detectedBrowser: 'chromium', detectedExecutablePath: '/snap/bin/chromium' },
      { platform: 'linux' },
    );
    expect(snapResult).toEqual({
      detected: true,
      browserKind: 'chromium',
      executablePath: '/snap/bin/chromium',
      snapPackaged: true,
    });

    const nativeResult = await resolveBrowserAvailability(
      { detectedBrowser: 'chrome', detectedExecutablePath: '/usr/bin/google-chrome' },
      { platform: 'linux', realpath: async (p) => p, readHead: async () => Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
    );
    expect(nativeResult).toEqual({
      detected: true,
      browserKind: 'chrome',
      executablePath: '/usr/bin/google-chrome',
    });
  });

  it('evaluates snapPackaged against the browser real-profile mode will actually launch on Linux', async () => {
    const elfHead = async () => Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
    const identityPath = async (p: string) => p;

    const nativeEdgeInRealProfile = await resolveBrowserAvailability(
      { detectedBrowser: 'brave', detectedExecutablePath: '/snap/bin/brave' },
      {
        platform: 'linux',
        realpath: identityPath,
        readHead: elfHead,
        useRealProfile: true,
        resolveRealProfileSource: async () => ({
          kind: 'edge',
          executablePath: '/usr/bin/microsoft-edge',
          userDataDir: '/home/user/.config/microsoft-edge',
        }),
      },
    );
    expect(nativeEdgeInRealProfile).toEqual({
      detected: true,
      browserKind: 'edge',
      executablePath: '/usr/bin/microsoft-edge',
    });

    const snapBraveInRealProfile = await resolveBrowserAvailability(
      { detectedBrowser: 'chrome', detectedExecutablePath: '/usr/bin/google-chrome' },
      {
        platform: 'linux',
        realpath: identityPath,
        readHead: elfHead,
        useRealProfile: true,
        resolveRealProfileSource: async () => ({
          kind: 'brave',
          executablePath: '/snap/bin/brave',
          userDataDir: '/home/user/snap/brave/current/.config/BraveSoftware/Brave-Browser',
        }),
      },
    );
    expect(snapBraveInRealProfile).toEqual({
      detected: true,
      browserKind: 'brave',
      executablePath: '/snap/bin/brave',
      snapPackaged: true,
    });

    let called = false;
    const isolatedSnap = await resolveBrowserAvailability(
      { detectedBrowser: 'brave', detectedExecutablePath: '/snap/bin/brave' },
      {
        platform: 'linux',
        realpath: identityPath,
        readHead: elfHead,
        useRealProfile: false,
        resolveRealProfileSource: async () => {
          called = true;
          return {
            kind: 'edge',
            executablePath: '/usr/bin/microsoft-edge',
            userDataDir: '/home/user/.config/microsoft-edge',
          };
        },
      },
    );
    expect(called).toBe(false);
    expect(isolatedSnap.snapPackaged).toBe(true);
  });
});
