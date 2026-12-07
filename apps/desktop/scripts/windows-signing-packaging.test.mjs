import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  collectPackagedWindowsPeFiles,
  signOneWindowsPeWithExternalCommand,
  signPackagedWindowsBinaries,
} from '../forge-windows-signing';
import { buildWindowsAuthenticodeAuditCommand } from './ci/package-lib.mjs';

let root = '';
let fixtureId = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy win signing '));
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function writeFixtureFiles(buildPath, relativeFiles) {
  for (const rel of relativeFiles) {
    const full = path.join(buildPath, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `fixture:${rel}`);
  }
}

function createFakePackagedDir() {
  const buildPath = path.join(root, `pkg-${++fixtureId}`);
  const expectedSigned = [
    'Cindy.exe',
    'resources/cindy-updater.exe',
    'resources/agent-net/cindy-agent-net.node',
    'resources/app.asar.unpacked/native/sqlite-vec/win32-x64/vec0.dll',
    'resources/app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
    'resources/app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/libvips-cpp-8.18.3.dll',
    'resources/app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64-0.35.3.node',
    'resources/app.asar.unpacked/node_modules/@parcel/watcher-win32-x64/watcher.node',
    'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    'resources/app.asar.unpacked/node_modules/loudness/impl/windows/adjust_get_current_system_volume_vista_plus.exe',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/conpty.node',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/conpty_console_list.node',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/pty.node',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/winpty-agent.exe',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/winpty.dll',
    'resources/app.asar.unpacked/node_modules/sherpa-onnx-win-x64/onnxruntime.dll',
    'resources/app.asar.unpacked/node_modules/sherpa-onnx-win-x64/onnxruntime_providers_shared.dll',
    'resources/app.asar.unpacked/node_modules/sherpa-onnx-win-x64/sherpa-onnx-c-api.dll',
    'resources/app.asar.unpacked/node_modules/sherpa-onnx-win-x64/sherpa-onnx-cxx-api.dll',
    'resources/app.asar.unpacked/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
    'resources/tools/android-platform-tools/win32-x64/AdbWinApi.dll',
    'resources/tools/android-platform-tools/win32-x64/AdbWinUsbApi.dll',
    'resources/tools/android-platform-tools/win32-x64/adb.exe',
    'resources/tools/remote-desktop/cindy-windows-desktop-host.exe',
    'resources/tools/remote-desktop/cindy-windows-desktop-host.node',
    'resources/tools/remote-desktop/cindy-windows-desktop-input.exe',
    'resources/tools/ripgrep/rg.exe',
    'resources/tools/windows-taskbar/cindy-windows-taskbar.node',
    'resources/tools/custom/UPPERCASE.DLL',
  ];

  const excludedOrNonPe = [
    // Electron root DLLs (e.g. Microsoft-signed DirectX libraries) are not re-signed
    'd3dcompiler_47.dll',
    'dxil.dll',
    'ffmpeg.dll',
    // Integrity-pinned Microsoft VC++ Runtime for updater
    'resources/cindy-updater-runtime/manifest.json',
    'resources/cindy-updater-runtime/vcruntime140.dll',
    'resources/cindy-updater-runtime/vcruntime140_1.dll',
    // Integrity-sealed optional remote-daemon bundle
    'resources/remote-daemon/release-manifest.json',
    'resources/remote-daemon/release/native/cindy-remote-media.exe',
    // Build intermediate directories (defensive exclusion matching macOS obj.target rule)
    'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/obj/sqlite3.obj',
    'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/obj/stale.dll',
    'resources/app.asar.unpacked/node_modules/node-pty/build/Release/obj.target/stale.node',
    // Non-PE files
    'resources/app.asar',
    'resources/windows-installation-version.ps1',
    'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.pdb',
    'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.lib',
    'resources/app.asar.unpacked/node_modules/better-sqlite3/lib/database.js',
  ];

  writeFixtureFiles(buildPath, [...expectedSigned, ...excludedOrNonPe]);
  return { buildPath, expectedSigned };
}

describe('Windows packaged PE signing', () => {
  it('passes Cindy.exe and all resources/app.asar.unpacked .exe/.dll/.node files to the external signing command', () => {
    const { buildPath, expectedSigned } = createFakePackagedDir();

    const recordFile = path.join(buildPath, 'signed-log.txt');
    const fakeSignerScript = path.join(buildPath, 'fake-signer.cjs');
    fs.writeFileSync(
      fakeSignerScript,
      [
        'const fs = require("node:fs");',
        'const target = process.argv[2];',
        'if (!target || !fs.existsSync(target)) process.exit(2);',
        `fs.appendFileSync(${JSON.stringify(recordFile)}, target + "\\n");`,
      ].join('\n'),
    );

    const signCmd = `"${process.execPath}" "${fakeSignerScript}" {file}`;
    const signed = signPackagedWindowsBinaries(buildPath, {
      executableName: 'Cindy',
      platform: 'win32',
      hostPlatform: 'win32',
      signCmd,
    });

    const recorded = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => path.relative(buildPath, line).split(path.sep).join('/'));

    expect(signed.map((p) => path.relative(buildPath, p).split(path.sep).join('/'))).toEqual(
      recorded,
    );
    expect(recorded[0]).toBe('Cindy.exe');
    expect([...recorded].sort()).toEqual([...expectedSigned].sort());
  });

  it('does not collect PE files through linked resource paths', () => {
    const buildPath = path.join(root, `pkg-${++fixtureId}`);
    writeFixtureFiles(buildPath, ['Cindy.exe', 'outside-resources/helper.dll', 'resources/real.node']);
    const resources = path.join(buildPath, 'resources');
    // Use a junction on Windows so the test also runs without symlink privileges.
    fs.symlinkSync(
      path.join(buildPath, 'outside-resources'),
      path.join(resources, 'linked-tools'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(buildPath, 'Cindy.exe'), path.join(resources, 'linked.exe'), 'file');
    }

    expect(collectPackagedWindowsPeFiles(buildPath, 'Cindy')).toEqual([
      path.join(buildPath, 'Cindy.exe'),
      path.join(resources, 'real.node'),
    ]);
  });

  it('fails closed when the external signing command returns non-zero', () => {
    const { buildPath } = createFakePackagedDir();
    const failingSignerScript = path.join(buildPath, 'fail-on-sqlite.cjs');
    fs.writeFileSync(
      failingSignerScript,
      [
        'const target = process.argv[2] || "";',
        'if (target.endsWith("better_sqlite3.node")) process.exit(42);',
      ].join('\n'),
    );

    const signCmd = `"${process.execPath}" "${failingSignerScript}" {file}`;
    expect(() =>
      signPackagedWindowsBinaries(buildPath, {
        executableName: 'Cindy',
        platform: 'win32',
        hostPlatform: 'win32',
        signCmd,
      }),
    ).toThrow(/sign command exited 42.*better_sqlite3\.node/);
  });

  it('rejects a signing command template missing the {file} placeholder', () => {
    const { buildPath } = createFakePackagedDir();
    expect(() =>
      signOneWindowsPeWithExternalCommand(
        path.join(buildPath, 'Cindy.exe'),
        `"${process.execPath}" -e "process.exit(0)"`,
      ),
    ).toThrow(/\{file\}/);
  });

  it('throws when the main Windows executable is missing', () => {
    const emptyBuildPath = path.join(root, `pkg-${++fixtureId}`);
    fs.mkdirSync(path.join(emptyBuildPath, 'resources'), { recursive: true });
    expect(() => collectPackagedWindowsPeFiles(emptyBuildPath, 'Cindy')).toThrow(
      /main Windows executable missing/,
    );
  });

  it('skips cleanly when CINDY_WIN_SIGN_CMD is unset or not packaging for Windows', () => {
    const { buildPath } = createFakePackagedDir();
    const calls = [];
    const signFile = (target) => calls.push(target);

    expect(
      signPackagedWindowsBinaries(buildPath, {
        executableName: 'Cindy',
        platform: 'win32',
        hostPlatform: 'win32',
        signCmd: '',
        signFile,
      }),
    ).toEqual([]);
    expect(
      signPackagedWindowsBinaries(buildPath, {
        executableName: 'Cindy',
        platform: 'darwin',
        hostPlatform: 'darwin',
        signCmd: 'fake {file}',
        signFile,
      }),
    ).toEqual([]);
    expect(
      signPackagedWindowsBinaries(buildPath, {
        executableName: 'Cindy',
        platform: 'win32',
        hostPlatform: 'darwin',
        signCmd: 'fake {file}',
        signFile,
      }),
    ).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('builds a PowerShell Authenticode audit covering .exe, .dll, and .node with escaped paths', () => {
    const command = buildWindowsAuthenticodeAuditCommand(
      "C:\\Cindy's Out\\Cindy-win32-x64",
      "C:\\Cindy's Out\\Cindy-win32-x64\\resources",
    );
    expect(command).toContain("C:\\Cindy''s Out\\Cindy-win32-x64");
    expect(command).toContain("C:\\Cindy''s Out\\Cindy-win32-x64\\resources");
    expect(command).toContain('-Filter *.exe');
    expect(command).toContain("'.dll','.node'");
    expect(command).toContain('Get-AuthenticodeSignature');
    expect(command).toContain('NotSigned');
    expect(command).toContain('HashMismatch');
  });
});
