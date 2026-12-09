import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  installPlatformService,
  uninstallPlatformService,
} from '../service/serviceManager.js';
import { NativeInputBridge } from '../platform/nativeInputBridge.js';

describe('OS service manager & NativeInputBridge', () => {
  let tmpRoot = '';

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-svc-input-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('installs initial versioned release and registers macOS LaunchAgent (signed bundle), Linux systemd, and Windows Scheduled Task without overwriting active versions', async () => {
    const releaseDir = path.join(tmpRoot, 'rel-0.1.0');
    await fs.mkdir(releaseDir, { recursive: true });
    await fs.writeFile(path.join(releaseDir, 'daemon.mjs'), '// v0.1.0\n', 'utf8');

    const homeDir = path.join(tmpRoot, 'home');
    const daemonRoot = path.join(tmpRoot, 'daemon-root');
    const calls: Array<{ file: string; args: string[] }> = [];
    const runner = async (file: string, args: string[]) => {
      calls.push({ file, args });
      return { stdout: '', stderr: '' };
    };

    const macBundleExec = path.posix.join(
      daemonRoot,
      'current',
      'CindyRemoteDaemon.app',
      'Contents',
      'MacOS',
      'CindyRemoteDaemon',
    );
    const macInstall = await installPlatformService({
      daemonRoot,
      platform: 'darwin',
      homeDir,
      nodeExecutable: '/usr/local/bin/node',
      appBundleExecutable: macBundleExec,
      release: { version: '0.1.0', sourceDir: releaseDir },
      runCommand: runner,
      getUid: () => 501,
    });
    expect(macInstall.installedVersion).toBe('0.1.0');
    expect(macInstall.registered).toBe(true);
    expect(macInstall.spec.content).toContain(macBundleExec);
    const writtenPlist = await fs.readFile(macInstall.spec.unitPath, 'utf8');
    expect(writtenPlist).toContain('app.cindy.remote-daemon');
    expect(calls.some((c) => c.file === 'launchctl' && c.args[0] === 'bootstrap')).toBe(true);

    const release2Dir = path.join(tmpRoot, 'rel-0.2.0');
    await fs.mkdir(release2Dir, { recursive: true });
    await fs.writeFile(path.join(release2Dir, 'daemon.mjs'), '// v0.2.0\n', 'utf8');
    const macSecond = await installPlatformService({
      daemonRoot,
      platform: 'darwin',
      homeDir,
      nodeExecutable: '/usr/local/bin/node',
      release: { version: '0.2.0', sourceDir: release2Dir },
      registerWithOs: false,
    });
    expect(macSecond.installedVersion).toBe('0.1.0');

    await uninstallPlatformService({
      daemonRoot,
      platform: 'darwin',
      homeDir,
      runCommand: runner,
      getUid: () => 501,
    });
    await expect(fs.access(macInstall.spec.unitPath)).rejects.toThrow();

    calls.length = 0;
    const linuxInstall = await installPlatformService({
      daemonRoot,
      platform: 'linux',
      homeDir,
      nodeExecutable: '/usr/bin/node',
      runCommand: runner,
    });
    expect(linuxInstall.registered).toBe(true);
    expect(calls).toEqual([
      { file: 'systemctl', args: ['--user', 'daemon-reload'] },
      { file: 'systemctl', args: ['--user', 'enable', '--now', 'cindy-remote-daemon.service'] },
    ]);

    calls.length = 0;
    const winInstall = await installPlatformService({
      daemonRoot,
      platform: 'win32',
      homeDir,
      nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
      runCommand: runner,
    });
    expect(winInstall.registered).toBe(true);
    expect(calls[0]?.file).toBe('powershell.exe');
    expect(calls[0]?.args).toContain('-File');
  });

  it('maps input on a negative-origin display, releases before EOF, and rejects unknown bounds (#15119)', async () => {
    if (process.platform === 'win32') return;
    const logFile = path.join(tmpRoot, 'received-input.jsonl');
    const helperBin = path.join(tmpRoot, 'mock-native-input');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--check') { process.stdout.write('ready\\n'); process.exit(0); }
if (args[0] === '--lock-state') { process.stdout.write('unlocked\\n'); process.exit(0); }
if (args[0] === '--lock-screen') { process.stdout.write('locked\\n'); process.exit(0); }
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
  process.stdout.write('ok\\n');
});
rl.on('close', () => fs.appendFileSync(${JSON.stringify(logFile)}, 'eof\\n'));
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const bridge = new NativeInputBridge({
      binaryPath: helperBin,
      platform: 'darwin',
      resolveDisplay: async (id) => {
        if (id === '1') return { id, name: 'Studio', x: -2001, y: 50, width: 2001, height: 1001 };
        if (id === 'invalid') return { id, name: 'Unreported origin', x: NaN, y: 0, width: 2001, height: 1001 };
        return null;
      },
    });

    expect(await bridge.canControl()).toBe(true);
    expect(await bridge.readLockState()).toBe('unlocked');
    const ac = new AbortController();
    await expect(bridge.lockScreen(() => true, ac.signal)).resolves.toBeUndefined();

    await bridge.start('1');
    const ok = await bridge.inject([
      { kind: 'move', x: 0.5, y: 0.25 },
      { kind: 'key', code: 'KeyA', down: true },
    ]);
    expect(ok).toBe(true);
    await bridge.release();

    const [inputLine, releaseLine, finalLine] = (await fs.readFile(logFile, 'utf8')).trim().split('\n');
    const recorded = JSON.parse(inputLine) as Array<
      Record<string, unknown>
    >;
    expect(recorded).toEqual([
      { kind: 'move', x: -1001, y: 300 },
      { kind: 'key', code: 'KeyA', down: true },
    ]);
    expect(releaseLine).toBe('[{"kind":"release"}]');
    expect(finalLine).toBe('eof');
    await expect(bridge.start('removed')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    try {
      await expect(bridge.start('invalid')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
      await expect(bridge.inject([{ kind: 'move', x: 0.5, y: 0.5 }])).resolves.toBe(false);
    } finally {
      await bridge.release();
    }
  });
});
