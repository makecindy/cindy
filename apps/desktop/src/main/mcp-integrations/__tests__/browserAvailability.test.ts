import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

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

// Item 12 (B16): Linux external browser availability must identify Snap-packaged
// binaries and Ubuntu transitional wrapper scripts so Settings guides users to
// the sidebar browser or a native .deb browser instead of failing silently.
// Gap: previous tests only checked path presence, not Snap confinement detection.
// Minimal failing input: Linux path `/snap/bin/chromium` or a `/usr/bin/chromium-browser`
// wrapper invoking `/snap/bin/chromium`. Tier: unit (temp dir, no browser launch).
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
    // Symlink-to-Snap resolution is verified via injected realpath so non-Developer-Mode
    // Windows accounts never fail with EPERM on real filesystem symlink creation.
    expect(
      await detectSnapBrowserExecutable('/usr/local/bin/chromium', {
        platform: 'linux',
        realpath: async () => '/snap/bin/chromium',
      }),
    ).toBe(true);
    expect(await detectSnapBrowserExecutable('/snap/bin/chromium', { platform: 'darwin' })).toBe(false);
  });

  // 依据：评审 #14385 (PRRT_kwDOTgdRUs697Kwr) 与 engineering-conventions.md §3.3 —
  // 真实符号链接测试必须先做 capability probe，避免未开启 Developer Mode 的 Windows 账号报 EPERM。
  // 覆盖缺口：上述主用例用注入 realpath 覆盖链接路径；此用例在宿主支持 symlink 时额外验证真实 fsRealpath 链路。
  // 最小失败输入：指向 Snap wrapper 脚本的真实符号链接。tier: unit。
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

  // 依据：Codex P2 (#14385) — 开启「使用我的浏览器登录态」时，实际启动的可执行文件由
  // browser-real-profile/source.ts 与 launch.ts 决定，未必等于 status.detectedExecutablePath。
  // 覆盖缺口：已有单测只检查 status.detectedExecutablePath，未覆盖登录态模式下选中原生浏览器或反向选中 Snap 浏览器。
  // 最小失败输入：status 探测到 /snap/bin/brave，而登录态模式选中原生 /usr/bin/microsoft-edge。
  // tier: unit。
  it('evaluates snapPackaged against the browser real-profile mode will actually launch on Linux', async () => {
    const elfHead = async () => Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
    const identityPath = async (p: string) => p;

    // Codex counterexample: status probes Snap Brave, but real-profile mode resolves native Edge.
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

    // Reverse case: status probes native Chrome, but real-profile default browser resolves Snap Brave.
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

    // Isolated mode (useRealProfile: false) keeps status.detectedExecutablePath without consulting real-profile source.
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
