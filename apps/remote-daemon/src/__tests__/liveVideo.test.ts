import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { checkWindow, verifyInstalledRelease, verifyProcesses, verifyWindowsMediaRuntime } from '../../scripts/verify-live-video.mjs';
import { contentTaggedVersion } from '../paths.js';
import { computeDirectorySha256 } from '../upgrade/versionedStore.js';

it('requires sustained new hardware UHD frames on one foreground HD60 stream', () => {
  const first = { pid: 7, stream: 'one', hd60: true, directUhdFrames: 71, otherFrames: 0 };
  const last = { ...first, directUhdFrames: 641 };
  expect(checkWindow(first, last, 10000)).toEqual({ frames: 570, senderFps: 57 });
  const middle = { ...first, directUhdFrames: 320 };
  expect(() => checkWindow(first, last, 10000, [middle, middle])).toThrow('NO_NEW_4K_FRAMES');
  expect(() => checkWindow(first, last, 10000, [{ ...middle, hd60: false }])).toThrow('SELECT_HD_60');
  expect(() => checkWindow(first, last, 9000)).toThrow('WINDOW_TOO_SHORT');
  for (const [patch, code] of [
    [{ pid: 8 }, 'STREAM_CHANGED'],
    [{ stream: 'two' }, 'STREAM_CHANGED'],
    [{ hd60: false }, 'SELECT_HD_60'],
    [{ otherFrames: 1 }, 'HARDWARE_OR_RESOLUTION_FALLBACK'],
    [{ directUhdFrames: 71 }, 'NO_NEW_4K_FRAMES'],
    [{ directUhdFrames: 570 }, 'BELOW_50_FPS'],
    [{ directUhdFrames: undefined }, 'COUNTERS'],
  ] as const) {
    expect(() => checkWindow(first, { ...last, ...patch }, 10000)).toThrow(code);
  }
});

it.each([
  ['plain', (version: string) => version],
  ['content-tagged', contentTaggedVersion],
])('rejects stale version pointers, changed payloads and media launched outside the active %s release', async (_kind, installedName) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-video-release-'));
  const resources = path.join(tmp, 'app resources');
  const source = path.join(resources, 'release');
  const root = path.join(tmp, 'service');
  const version = '1.2.3';
  const mac = process.platform === 'darwin';
  const win = process.platform === 'win32';
  const contents = 'CindyRemoteDaemon.app/Contents';
  const media = win ? 'cindy-remote-media.exe' : 'cindy-remote-media';
  const helpers = mac ? [media, 'cindy-macos-h264-capture', 'cindy-macos-desktop-input', 'cindy-recovery-key', 'cindy-remote-desktop-menu', 'cindy-viewer-display']
    : win ? [media, 'cindy-windows-desktop-input.exe', 'cindy-remote-launcher.exe'] : [media, 'cindy-linux-desktop-capture'];
  const runtime = win ? 'native/node.exe' : 'native/node';
  const tools = mac ? contents + '/Resources/tools/remote-desktop' : 'native';
  const entry = mac ? contents + '/MacOS/CindyRemoteDaemon' : runtime;
  const put = async (file: string, value: unknown) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value));
  };
  try {
    const meta = { version, platform: process.platform, arch: process.arch };
    await put(path.join(source, 'version.json'), meta);
    for (const file of ['daemon.mjs', 'core.wasm', runtime, ...helpers.map(h => 'native/' + h),
      ...(mac ? [entry, contents + '/Resources/core.wasm', ...helpers.map(h => tools + '/' + h)] : [])]) {
      await put(path.join(source, file), file);
    }
    const sha256 = await computeDirectorySha256(source);
    await put(path.join(resources, 'release-manifest.json'), { ...meta, sha256 });
    const installedVersion = installedName(version, sha256);
    const installed = path.join(root, 'versions', installedVersion);
    await cp(source, installed, { recursive: true });
    await symlink(installed, path.join(root, 'current'), win ? 'junction' : 'dir');
    const pointer = path.join(root, 'state/current-version.json');
    await put(pointer, { version: contentTaggedVersion(version, '0'.repeat(64)) });
    const upgrade = path.join(root, 'state/upgrade-state.json');
    await put(upgrade, { activeVersion: installedVersion, stagedVersion: '1.2.4' });
    const verify = () => verifyInstalledRelease(resources, root, version);
    await expect(verify()).rejects.toThrow('ACTIVE_VERSION');
    await put(pointer, { version: installedVersion });
    await expect(verify()).rejects.toThrow('UPGRADE_INCOMPLETE');
    await put(upgrade, { activeVersion: installedVersion });
    const current = await realpath(installed);
    await expect(verify()).resolves.toEqual({ current, digest: sha256, installedVersion });
    const processes = [
      { ProcessId: 10, ParentProcessId: 1, ExecutablePath: path.join(current, entry),
        CommandLine: `"node" "${path.join(current, 'daemon.mjs')}" start --managed` },
      { ProcessId: 11, ParentProcessId: 10, ExecutablePath: path.join(current, tools, media) },
      { ProcessId: 12, ParentProcessId: 11, ExecutablePath: path.join(current, tools, 'cindy-macos-h264-capture') },
    ];
    if (win) {
      const stable = path.join(root, 'state', media);
      await cp(path.join(current, tools, media), stable);
      processes[1]!.ExecutablePath = stable;
    }
    if (mac) {
      const supervisor = path.join(root, 'state', entry);
      await put(supervisor, 'supervisor');
      processes[0]!.ParentProcessId = 9;
      processes.push({ ProcessId: 9, ParentProcessId: 1, ExecutablePath: path.join(current, runtime) });
      await expect(verifyProcesses(current, 10, 11, processes)).rejects.toThrow('SUPERVISOR_PATH');
      processes[3]!.ExecutablePath = supervisor;
    }
    await verifyProcesses(current, 10, 11, processes);
    await expect(verifyProcesses(current, 8, 11, processes)).rejects.toThrow('PROCESS_TREE');
    processes[1]!.ExecutablePath = path.join(source, tools, media);
    await expect(verifyProcesses(current, 10, 11, processes)).rejects.toThrow('MEDIA_PATH');
    await put(path.join(installed, tools, media), 'old media, same version');
    await expect(verify()).rejects.toThrow('INSTALLED_DIGEST');
    await put(path.join(source, tools, media), 'replaced after packaging');
    await expect(verify()).rejects.toThrow('PACKAGE_DIGEST');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

it('checks the Windows firewall-stable media path against the active release bytes', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cindy-stable-media-'));
  try {
    const root = await realpath(temp);
    const current = path.join(root, 'versions', '1.2.3');
    const source = path.join(current, 'native', 'cindy-remote-media.exe');
    const stable = path.join(root, 'state', 'cindy-remote-media.exe');
    await mkdir(path.dirname(source), { recursive: true });
    await mkdir(path.dirname(stable));
    await writeFile(source, 'current');
    await writeFile(stable, 'expired');
    await expect(verifyWindowsMediaRuntime(current, source)).rejects.toThrow('MEDIA_PATH');
    await expect(verifyWindowsMediaRuntime(current, stable)).rejects.toThrow('MEDIA_DIGEST');
    await writeFile(stable, 'current');
    await verifyWindowsMediaRuntime(current, stable);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
