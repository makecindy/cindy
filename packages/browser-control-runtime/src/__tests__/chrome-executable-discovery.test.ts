import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  findChromeExecutableMac,
  resolveBrowserExecutableForPlatform,
  resolveGoogleChromeExecutableForPlatform,
} from '../_generated/extension/src/browser/chrome.executables.js';
import type { ResolvedBrowserConfig } from '../_generated/extension/src/browser/config.js';

const stablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const bravePath = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const testHome = path.join(path.sep, 'Users', 'test');
const betaPaths = [
  '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
  path.join(
    testHome,
    'Applications',
    'Google Chrome Beta.app',
    'Contents',
    'MacOS',
    'Google Chrome Beta',
  ),
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('macOS Chrome executable discovery', () => {
  it.each(betaPaths)('detects Chrome Beta at %s', (betaPath) => {
    vi.spyOn(os, 'homedir').mockReturnValue(testHome);
    vi.spyOn(fs, 'existsSync').mockImplementation(
      (candidate) => String(candidate) === betaPath,
    );

    expect(findChromeExecutableMac()).toEqual({
      kind: 'chrome',
      path: betaPath,
    });
    expect(resolveGoogleChromeExecutableForPlatform('darwin')).toEqual({
      kind: 'chrome',
      path: betaPath,
    });
  });

  it('keeps stable Chrome ahead of Beta', () => {
    vi.spyOn(os, 'homedir').mockReturnValue(testHome);
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) =>
      [stablePath, ...betaPaths].includes(String(candidate)),
    );

    expect(findChromeExecutableMac()).toEqual({ kind: 'chrome', path: stablePath });
    expect(resolveGoogleChromeExecutableForPlatform('darwin')).toEqual({
      kind: 'chrome',
      path: stablePath,
    });
  });

  it('keeps stable third-party browsers ahead of Beta', () => {
    vi.spyOn(os, 'homedir').mockReturnValue(testHome);
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) =>
      [bravePath, ...betaPaths].includes(String(candidate)),
    );

    expect(findChromeExecutableMac()).toEqual({ kind: 'brave', path: bravePath });
    expect(resolveGoogleChromeExecutableForPlatform('darwin')).toEqual({
      kind: 'chrome',
      path: betaPaths[0],
    });
  });

  it('prefers newest cached Playwright chrome-headless-shell on macOS only in headless mode', () => {
    const prevEnv = process.env.PLAYWRIGHT_BROWSERS_PATH;
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    try {
      const cacheRoot = path.join(testHome, 'Library', 'Caches', 'ms-playwright');
      const archDir =
        process.arch === 'arm64' ? 'chrome-headless-shell-mac-arm64' : 'chrome-headless-shell-mac-x64';
      const olderShell = path.join(
        cacheRoot,
        'chromium_headless_shell-1180',
        archDir,
        'chrome-headless-shell',
      );
      const newerShell = path.join(
        cacheRoot,
        'chromium_headless_shell-1223',
        archDir,
        'chrome-headless-shell',
      );
      const customBin = path.join(testHome, 'bin', 'custom-chrome');

      vi.spyOn(os, 'homedir').mockReturnValue(testHome);
      vi.spyOn(fs, 'readdirSync').mockImplementation((dir) => {
        if (String(dir) === cacheRoot) {
          return [
            'chromium_headless_shell-1180',
            'chromium_headless_shell-1223',
            'chromium-1223',
          ] as never;
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      vi.spyOn(fs, 'existsSync').mockImplementation((candidate) =>
        [stablePath, olderShell, newerShell, customBin].includes(String(candidate)),
      );

      const baseConfig = { headless: false } as ResolvedBrowserConfig;

      // Headless via config or explicit override picks the newest chrome-headless-shell.
      expect(
        resolveBrowserExecutableForPlatform({ ...baseConfig, headless: true }, 'darwin'),
      ).toEqual({ kind: 'chromium', path: newerShell });
      expect(
        resolveBrowserExecutableForPlatform(baseConfig, 'darwin', { headless: true }),
      ).toEqual({ kind: 'chromium', path: newerShell });

      // Explicit executablePath still wins in headless mode.
      expect(
        resolveBrowserExecutableForPlatform(
          { ...baseConfig, headless: true, executablePath: customBin },
          'darwin',
        ),
      ).toEqual({ kind: 'custom', path: customBin });

      // Headed mode never selects chrome-headless-shell; it keeps desktop Chrome.
      expect(
        resolveBrowserExecutableForPlatform(baseConfig, 'darwin', { headless: false }),
      ).toEqual({ kind: 'chrome', path: stablePath });
    } finally {
      if (prevEnv === undefined) {
        delete process.env.PLAYWRIGHT_BROWSERS_PATH;
      } else {
        process.env.PLAYWRIGHT_BROWSERS_PATH = prevEnv;
      }
    }
  });
});
