import './nodeHelperFixtures.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildPlatformServiceSpec,
  buildWindowsTaskConfig,
  WINDOWS_TASK_LAUNCHER,
  WINDOWS_TASK_RETRY_EXIT_CODE,
} from '../service/platformService.js';
import { buildRemoteDaemonPaths } from '../paths.js';
import { VersionedDaemonStore } from '../upgrade/versionedStore.js';
import {
  describeWindowsTaskMigrationFailure,
  installPlatformService,
  migrateWindowsDaemonTask,
  uninstallPlatformService,
  wasWindowsTaskMigrationFailureLogged,
} from '../service/serviceManager.js';
import { NativeInputBridge } from '../platform/nativeInputBridge.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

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
    await fs.mkdir(path.join(release2Dir, 'native'));
    await fs.writeFile(path.join(release2Dir, 'native', 'cindy-remote-launcher.exe'), 'launcher');
    const winInstall = await installPlatformService({
      release: { version: '0.2.0', sourceDir: release2Dir },
      daemonRoot,
      platform: 'win32',
      homeDir,
      nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
      runCommand: runner,
    });
    expect(winInstall.registered).toBe(true);
    expect(winInstall.installedVersion).toBe('0.1.0');
    expect(await fs.readFile(path.join(daemonRoot, 'state', 'cindy-remote-launcher-v2.exe'), 'utf8')).toBe('launcher');
    expect(await fs.readFile(path.join(daemonRoot, 'state', 'supervisor.mjs'), 'utf8')).toBe('// v0.1.0\n');
    expect(calls[0]?.file).toBe('powershell.exe');
    expect(calls[0]?.args).toContain('-File');
  });

  const supervisorRuntimeName = process.platform === 'win32' ? 'node.exe' : 'node';

  async function registerInstalledService(daemonRoot: string, releaseDir: string) {
    const commands: string[][] = [];
    await installPlatformService({
      daemonRoot,
      platform: 'darwin',
      homeDir: path.join(tmpRoot, 'home'),
      release: { version: '0.1.0', sourceDir: releaseDir },
      runCommand: async (file, args) => {
        commands.push([file, ...args]);
        return { stdout: '', stderr: '' };
      },
      getUid: () => 501,
    });
    return commands;
  }

  async function createRuntimeRelease(runtimeBytes: string) {
    const releaseDir = path.join(tmpRoot, 'rel-runtime');
    await fs.mkdir(path.join(releaseDir, 'native'), { recursive: true });
    await fs.writeFile(path.join(releaseDir, 'daemon.mjs'), '// v0.1.0\n', 'utf8');
    await fs.writeFile(path.join(releaseDir, 'native', supervisorRuntimeName), runtimeBytes);
    return releaseDir;
  }

  it('keeps the installed supervisor runtime in place when an unchanged service is registered again', async () => {
    const daemonRoot = path.join(tmpRoot, 'daemon-root');
    const releaseDir = await createRuntimeRelease('runtime-a');
    const installed = path.join(daemonRoot, 'state', supervisorRuntimeName);

    await registerInstalledService(daemonRoot, releaseDir);
    const first = await fs.stat(installed, { bigint: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      const commands = await registerInstalledService(daemonRoot, releaseDir);
      expect(commands).toEqual([['launchctl', 'bootstrap', 'gui/501', expect.stringContaining('app.cindy.remote-daemon.plist')]]);
    }
    const last = await fs.stat(installed, { bigint: true });

    expect(await fs.readFile(installed, 'utf8')).toBe('runtime-a');
    expect({ ino: last.ino, mtimeNs: last.mtimeNs }).toEqual({ ino: first.ino, mtimeNs: first.mtimeNs });
    expect((await fs.readdir(path.join(daemonRoot, 'state'))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('reinstalls the supervisor runtime when its bytes or mode no longer match the active release', async () => {
    const daemonRoot = path.join(tmpRoot, 'daemon-root');
    const releaseDir = await createRuntimeRelease('runtime-a');
    const installed = path.join(daemonRoot, 'state', supervisorRuntimeName);
    const active = path.join(daemonRoot, 'current', 'native', supervisorRuntimeName);

    await registerInstalledService(daemonRoot, releaseDir);
    await fs.writeFile(active, 'runtime-b');
    await registerInstalledService(daemonRoot, releaseDir);
    expect(await fs.readFile(installed, 'utf8')).toBe('runtime-b');

    await fs.writeFile(installed, 'tampered!');
    await registerInstalledService(daemonRoot, releaseDir);
    expect(await fs.readFile(installed, 'utf8')).toBe('runtime-b');

    await fs.chmod(installed, 0o600);
    await registerInstalledService(daemonRoot, releaseDir);
    expect((await fs.stat(installed)).mode & 0o777).toBe(0o700);
    expect(await fs.readFile(installed, 'utf8')).toBe('runtime-b');
  });

  it.runIf(process.platform !== 'win32')('checks the last partial chunk and replaces a runtime with hard links or extra mode bits', async () => {
    const daemonRoot = path.join(tmpRoot, 'daemon-root');
    const bytes = 'a'.repeat(1024 * 1024 + 1);
    const releaseDir = await createRuntimeRelease(bytes);
    const installed = path.join(daemonRoot, 'state', supervisorRuntimeName);
    const linked = path.join(tmpRoot, 'linked-runtime');

    await registerInstalledService(daemonRoot, releaseDir);
    await fs.writeFile(installed, bytes.slice(1) + 'b');
    await registerInstalledService(daemonRoot, releaseDir);
    expect(await fs.readFile(installed, 'utf8')).toBe(bytes);

    await fs.link(installed, linked);
    await registerInstalledService(daemonRoot, releaseDir);
    const replacement = await fs.stat(installed, { bigint: true });
    const original = await fs.stat(linked, { bigint: true });
    expect(replacement.ino).not.toBe(original.ino);
    expect(await fs.readFile(linked, 'utf8')).toBe(bytes);

    await fs.chmod(installed, 0o1700);
    await registerInstalledService(daemonRoot, releaseDir);
    expect((await fs.stat(installed)).mode & 0o7777).toBe(0o700);
  });

  it('only migrates an authorized legacy task from a verified bundle and preserves registration on command failure', async () => {
    const sourceDir = path.join(tmpRoot, 'bundle');
    const state = path.join(tmpRoot, 'state');
    await fs.mkdir(state);
    await fs.mkdir(path.join(sourceDir, 'native'), { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'native', 'cindy-remote-launcher.exe'), 'launcher');
    const unit = path.join(state, 'cindy-remote-daemon-register.ps1');
    await fs.writeFile(unit, 'old registration');
    const runCommand = vi.fn(async (_file: string, _args: string[]) => ({ stdout: '', stderr: '' }));
    const release = { version: '0.2.0', sourceDir };
    const options = { daemonRoot: tmpRoot, release, authorized: () => true, runCommand };
    await migrateWindowsDaemonTask({ ...options, authorized: () => false });
    await expect(migrateWindowsDaemonTask({ ...options, release: { ...release, sha256: 'bad' } }))
      .rejects.toThrow('REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH');
    expect(await fs.readdir(state)).toEqual([path.basename(unit)]);
    expect(runCommand).not.toHaveBeenCalled();
    const running = path.join(state, 'cindy-remote-launcher.exe');
    await fs.writeFile(running, 'previous launcher');
    await expect(migrateWindowsDaemonTask({ ...options, release: { ...release, sha256: 'bad' } }))
      .rejects.toThrow('REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH');
    runCommand.mockRejectedValueOnce(Object.assign(new Error('spawn failed'), { code: 'ENOENT' }));
    await expect(migrateWindowsDaemonTask(options)).rejects.toThrow('spawn failed');
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(unit, 'utf8')).toBe('old registration');
    runCommand.mockRejectedValueOnce(Object.assign(new Error('script failed'), { code: 1 }));
    await expect(migrateWindowsDaemonTask(options)).rejects.toThrow('script failed');
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(unit, 'utf8')).toBe('old registration');
    await migrateWindowsDaemonTask(options);
    expect(runCommand.mock.calls[2]?.[1].at(-1)).toBe('-MigrateOnly');
    const script = await fs.readFile(unit, 'utf8');
    expect(script).toContain('cindy-remote-launcher.exe');
    expect(script).toMatch(/Get-ScheduledTask .* -ErrorAction Stop/);
    expect(script).toContain('cindy-remote-launcher-v2.exe');
    expect(await fs.readFile(running, 'utf8')).toBe('previous launcher');
    expect(await fs.readFile(path.join(state, 'cindy-remote-launcher-v2.exe'), 'utf8')).toBe('launcher');
    expect(await fs.readdir(state)).toHaveLength(3);
  });

  it.each(['recovered', 'revoked', 'unavailable'])('limits Windows launcher migration retries: %s', async (outcome) => {
    const state = path.join(tmpRoot, 'state');
    await fs.mkdir(state);
    await fs.writeFile(path.join(state, 'cindy-remote-launcher-v2.exe'), 'launcher');
    const unit = path.join(state, 'cindy-remote-daemon-register.ps1');
    await fs.writeFile(unit, 'old registration');
    let authorized = true;
    const busy = Object.assign(new Error('scheduler busy'), { code: WINDOWS_TASK_RETRY_EXIT_CODE });
    const runCommand = vi.fn(async (_file: string, _args: string[]) => ({ stdout: '', stderr: '' }))
      .mockRejectedValueOnce(busy);
    if (outcome === 'unavailable') runCommand.mockRejectedValueOnce(busy);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const migration = migrateWindowsDaemonTask({
        daemonRoot: tmpRoot, release: { version: '0.2.0', sourceDir: tmpRoot },
        authorized: () => authorized, runCommand,
      }).catch(error => error);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      expect(runCommand).toHaveBeenCalledTimes(1);
      if (outcome === 'revoked') authorized = false;
      await vi.runAllTimersAsync();
      expect(await migration).toBe(outcome === 'unavailable' ? busy : undefined);
      expect(runCommand).toHaveBeenCalledTimes(authorized ? 2 : 1);
      for (const [file, args] of runCommand.mock.calls) {
        expect(file).toBe('powershell.exe');
        expect(args.at(-1)).toBe('-MigrateOnly');
      }
      const registration = await fs.readFile(unit, 'utf8');
      if (outcome === 'recovered') expect(registration).toContain('cindy-remote-launcher-v2.exe');
      else expect(registration).toBe('old registration');
      expect(await fs.readdir(state)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.runIf(process.platform === 'win32').each([
    ['ResourceBusy', 'SchedulerBusy', WINDOWS_TASK_RETRY_EXIT_CODE],
    ['PermissionDenied', 'AccessDenied', 1],
    ['ObjectNotFound', 'OtherObjectMissing', 1],
    ['ObjectNotFound', 'CmdletizationQuery_NotFound', 0],
  ] as const)('classifies PowerShell query errors during migration: %s / %s', async (category, errorId, code) => {
    const spec = buildPlatformServiceSpec({
      platform: 'win32', homeDir: tmpRoot, daemonRoot: tmpRoot,
      nodeExecutable: process.execPath, brandSlug: path.basename(tmpRoot),
    });
    await fs.mkdir(path.dirname(spec.unitPath));
    await fs.writeFile(spec.unitPath, spec.content);
    const result = promisify(execFile)('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `
        function New-ScheduledTaskAction {}
        function Get-ScheduledTask {
          [CmdletBinding()]param($TaskName, $TaskPath)
          Write-Error -Category ${category} -ErrorId ${errorId} -Message 'query failed'
        }
        function Set-ScheduledTask { throw 'unexpected update' }
        function Register-ScheduledTask { throw 'unexpected registration' }
        function Start-ScheduledTask { throw 'unexpected start' }
        & $env:TEST_MIGRATION_SCRIPT -MigrateOnly
        exit $LASTEXITCODE
      `,
    ], { windowsHide: true, env: { ...process.env, TEST_MIGRATION_SCRIPT: spec.unitPath } });
    if (code === 0) await expect(result).resolves.toMatchObject({ stderr: '' });
    else await expect(result).rejects.toMatchObject({ code });
  });

  it.runIf(process.platform === 'win32')('observes Windows task actions in PowerShell migration without updating mismatched tasks', async () => {
    const brandSlug = path.basename(tmpRoot);
    const spec = buildPlatformServiceSpec({
      platform: 'win32', homeDir: tmpRoot, daemonRoot: tmpRoot,
      nodeExecutable: process.execPath, brandSlug,
    });
    const task = buildWindowsTaskConfig({
      daemonRoot: tmpRoot, nodeExecutable: process.execPath, brandSlug,
    });
    await fs.mkdir(path.dirname(spec.unitPath));
    await fs.writeFile(spec.unitPath, spec.content);
    const cases = [
      { execute: task.nodeExecutable, arguments: task.taskArg, migrated: true },
      { execute: task.nodeExecutable, arguments: `${task.taskArg} `, migrated: false },
      { execute: task.previousLauncher, arguments: task.launcherArgs, migrated: true },
      { execute: task.launcher, arguments: task.launcherArgs, migrated: false },
      { execute: task.nodeExecutable, arguments: task.taskArg, migrated: true, denyEncoding: true },
      { execute: task.previousLauncher, arguments: task.launcherArgs, migrated: true, denyEncoding: true },
    ];
    for (const item of cases) {
      if (item.denyEncoding) {
        await fs.writeFile(spec.unitPath, spec.content.replace(
          /\[Console\]::OutputEncoding = [^\r\n]+/, "throw 'encoding denied'",
        ));
      }
      const result = await promisify(execFile)('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `
          function New-ScheduledTaskAction { param($Execute, $Argument) [pscustomobject]@{ Execute = $Execute; Arguments = $Argument } }
          function Get-ScheduledTask {
            [CmdletBinding()]param($TaskName, $TaskPath)
            [pscustomobject]@{ TaskName = $TaskName; TaskPath = $TaskPath; Actions = @([pscustomobject]@{ Execute = $env:TEST_ACTION_EXECUTE; Arguments = $env:TEST_ACTION_ARGUMENTS }) }
          }
          function Set-ScheduledTask { param($TaskName, $TaskPath, $Action) $global:updated = $true }
          & $env:TEST_MIGRATION_SCRIPT -MigrateOnly
          if ($global:updated) { Write-Output 'UPDATED' }
          exit $LASTEXITCODE
        `,
      ], {
        windowsHide: true,
        env: {
          ...process.env,
          TEST_MIGRATION_SCRIPT: spec.unitPath,
          TEST_ACTION_EXECUTE: item.execute,
          TEST_ACTION_ARGUMENTS: item.arguments,
        },
      });
      const lines = result.stdout.trim().split(/\r?\n/);
      const expectedLines = item.denyEncoding
        ? [{ state: 'encodingFailed' }]
        : [{ state: 'single', execute: item.execute, arguments: item.arguments }];
      const observations = lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line));
      expect(observations).toEqual(expectedLines);
      expect(lines.includes('UPDATED')).toBe(item.migrated);
    }
  });

  function windowsTaskFor(daemonRoot: string) {
    const store = new VersionedDaemonStore(daemonRoot);
    const nodeExecutable = path.join(store.paths.stateDir, 'node.exe');
    const paths = buildRemoteDaemonPaths(daemonRoot, 'win32');
    const taskArg = `"${paths.supervisorFile}" supervise --root "${paths.root}"`;
    return {
      nodeExecutable,
      taskArg,
      previousLauncher: path.win32.join(paths.stateDir, 'cindy-remote-launcher.exe'),
      launcher: path.win32.join(paths.stateDir, 'cindy-remote-launcher-v2.exe'),
      launcherArgs: `"${nodeExecutable}" ${taskArg}`,
    };
  }

  it('records the Windows task migration outcome from observed task actions', async () => {
    const sourceDir = path.join(tmpRoot, 'bundle');
    await fs.mkdir(path.join(sourceDir, 'native'), { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'native', 'cindy-remote-launcher.exe'), 'launcher');
    type Task = ReturnType<typeof windowsTaskFor>;
    type Observation = { state: 'missing' } | { state: 'unexpected' } | { state: 'single'; execute: string; arguments: string };
    const run = async (daemonRoot: string, stdout: string) => {
      await fs.mkdir(path.join(daemonRoot, 'state'), { recursive: true });
      const runCommand = vi.fn(async () => ({ stdout, stderr: '' }));
      await migrateWindowsDaemonTask({
        daemonRoot, release: { version: '0.2.0', sourceDir },
        authorized: () => true, runCommand,
      });
      const log = await fs.readFile(path.join(daemonRoot, 'logs', 'task-migration.log'), 'utf8');
      const lines = log.trim().split('\n');
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(Object.keys(record)).toEqual(['stage', 'code']);
      expect(log).not.toContain(daemonRoot);
      return { log, record };
    };
    const actionCases: Array<{ observe: (task: Task) => Observation; code: string }> = [
      { observe: task => ({ state: 'single', execute: task.nodeExecutable, arguments: task.taskArg }), code: 'MIGRATED_LEGACY_NODE' },
      { observe: task => ({ state: 'single', execute: task.previousLauncher, arguments: task.launcherArgs }), code: 'MIGRATED_PREVIOUS_LAUNCHER' },
      { observe: task => ({ state: 'single', execute: task.launcher, arguments: task.launcherArgs }), code: 'TASK_CURRENT' },
      { observe: task => ({ state: 'single', execute: task.nodeExecutable, arguments: `${task.taskArg} ` }), code: 'TASK_UNEXPECTED' },
      { observe: task => ({ state: 'single', execute: task.previousLauncher, arguments: task.taskArg }), code: 'TASK_UNEXPECTED' },
      { observe: task => ({ state: 'single', execute: task.launcher, arguments: `${task.launcherArgs} ` }), code: 'TASK_UNEXPECTED' },
      { observe: task => ({ state: 'single', execute: task.launcher.toUpperCase(), arguments: task.launcherArgs }), code: 'TASK_CURRENT' },
      { observe: task => ({ state: 'single', execute: 'constructor', arguments: task.launcherArgs }), code: 'TASK_UNEXPECTED' },
      { observe: () => ({ state: 'unexpected' }), code: 'TASK_UNEXPECTED' },
      { observe: () => ({ state: 'missing' }), code: 'TASK_MISSING' },
    ];
    for (const [index, { observe, code }] of actionCases.entries()) {
      const daemonRoot = path.join(tmpRoot, `action-${index}`);
      const observation = observe(windowsTaskFor(daemonRoot));
      const { log, record } = await run(daemonRoot, `${index === 0 ? 'banner\r\n' : ''}${JSON.stringify(observation)}\r\n`);
      expect(record).toEqual({ stage: 'result', code });
      if (observation.state === 'single') {
        expect(log).not.toContain(observation.execute);
        expect(log).not.toContain(observation.arguments);
      }
    }
    const rawCases: Array<[string, string]> = [
      ['', 'UNKNOWN'],
      ['not json\n', 'UNKNOWN'],
      ['{"state":"encodingFailed"}\n', 'OUTPUT_ENCODING_FAILED'],
      ['constructor\n', 'UNKNOWN'],
      ['__proto__\n', 'UNKNOWN'],
      ['toString\n', 'UNKNOWN'],
      ['MIGRATED_LEGACY_NODE\n', 'UNKNOWN'],
      ['{"state":"constructor"}\n', 'UNKNOWN'],
      ['{"state":"single","execute":1,"arguments":"x"}\n', 'UNKNOWN'],
      ['[]\n', 'UNKNOWN'],
    ];
    for (const [index, [stdout, code]] of rawCases.entries()) {
      const daemonRoot = path.join(tmpRoot, `raw-${index}`);
      const { record } = await run(daemonRoot, stdout);
      expect(record).toEqual({ stage: 'result', code });
    }
  });

  it.each([
    ['writeFile', 'script'],
    ['rename', 'registration'],
    ['rm', 'cleanup'],
  ] as const)('identifies migration script %s failures without exposing paths', async (operation, stage) => {
    const state = path.join(tmpRoot, 'state');
    await fs.mkdir(state);
    await fs.writeFile(path.join(state, WINDOWS_TASK_LAUNCHER), 'launcher');
    const denied = Object.assign(new Error(tmpRoot), { code: 'EACCES' });
    const runCommand = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const failure = vi.spyOn(fs, operation).mockRejectedValueOnce(denied);
    try {
      await expect(migrateWindowsDaemonTask({
        daemonRoot: tmpRoot, release: { version: '0.2.0', sourceDir: tmpRoot },
        authorized: () => true, runCommand,
      })).rejects.toBe(denied);
    } finally {
      failure.mockRestore();
    }
    expect(runCommand).toHaveBeenCalledTimes(operation === 'writeFile' ? 0 : 1);
    const expected = { stage, code: 'IO_ERROR' };
    expect(describeWindowsTaskMigrationFailure(denied)).toEqual(expected);
    expect(wasWindowsTaskMigrationFailureLogged(denied)).toBe(true);
    const log = await fs.readFile(path.join(tmpRoot, 'logs', 'task-migration.log'), 'utf8');
    expect(log.trim().split('\n').map(line => JSON.parse(line))).toEqual(
      operation === 'writeFile' ? [expected] : [{ stage: 'result', code: 'UNKNOWN' }, expected],
    );
  });

  it('records fixed Windows task migration failure stages and reason codes', async () => {
    const sourceDir = path.join(tmpRoot, 'bundle');
    const state = path.join(tmpRoot, 'state');
    const logFile = path.join(tmpRoot, 'logs', 'task-migration.log');
    const readRecords = async () => (await fs.readFile(logFile, 'utf8')).trim().split('\n').map(line => {
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(record)).toEqual(['stage', 'code']);
      return record;
    });
    await fs.mkdir(state);
    await fs.mkdir(path.join(sourceDir, 'native'), { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'native', 'cindy-remote-launcher.exe'), 'launcher');
    const release = { version: '0.2.0', sourceDir };

    await migrateWindowsDaemonTask({ daemonRoot: tmpRoot, release, authorized: () => false });
    const digestFailure = await migrateWindowsDaemonTask({
      daemonRoot: tmpRoot, release: { ...release, sha256: 'bad' }, authorized: () => true,
    }).catch(error => error);
    if (!(digestFailure instanceof Error)) throw new Error('expected digest failure');
    expect(digestFailure.message).toBe('REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH');
    expect(describeWindowsTaskMigrationFailure(digestFailure)).toEqual({ stage: 'launcher', code: 'DIGEST_MISMATCH' });
    const failed = Object.assign(new Error('script failed'), { code: 1 });
    await expect(migrateWindowsDaemonTask({
      daemonRoot: tmpRoot, release, authorized: () => true, runCommand: vi.fn(async () => { throw failed; }),
    })).rejects.toBe(failed);
    expect(describeWindowsTaskMigrationFailure(failed)).toEqual({ stage: 'command', code: 'COMMAND_FAILED' });
    const busy = Object.assign(new Error('scheduler busy'), { code: WINDOWS_TASK_RETRY_EXIT_CODE });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const retry = migrateWindowsDaemonTask({
        daemonRoot: tmpRoot, release, authorized: () => true,
        runCommand: vi.fn(async () => { throw busy; }),
      }).catch(error => error);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      await vi.runAllTimersAsync();
      await expect(retry).resolves.toBe(busy);
      expect(describeWindowsTaskMigrationFailure(busy)).toEqual({ stage: 'command', code: 'RETRY_EXHAUSTED' });
    } finally {
      vi.useRealTimers();
    }
    expect(await readRecords()).toEqual([
      { stage: 'authorize', code: 'ABORTED' },
      { stage: 'launcher', code: 'DIGEST_MISMATCH' },
      { stage: 'command', code: 'COMMAND_FAILED' },
      { stage: 'command', code: 'RETRY_EXHAUSTED' },
    ]);
    const content = await fs.readFile(logFile, 'utf8');
    expect(content).not.toContain(tmpRoot);
    expect(content).not.toContain('script failed');
    expect(content).not.toContain('scheduler busy');
  });

  it('unregisters before the managed Windows process exits but stops the tree on an external uninstall', async () => {
    const runCommand = vi.fn(async (_file: string, _args: string[]) => ({ stdout: '', stderr: '' }));
    const options = { daemonRoot: tmpRoot, platform: 'win32' as const, brandSlug: 'cindycn', runCommand };
    await uninstallPlatformService({ ...options, fromManagedDaemon: true });
    await uninstallPlatformService(options);
    const commands = runCommand.mock.calls.map(([, args]) => args.at(-1));
    expect(commands[0]).toBe("Unregister-ScheduledTask -TaskName 'cindycn-remote-daemon' -Confirm:$false");
    expect(commands[1]).toMatch(/Stop-ScheduledTask .*cindycn-remote-daemon.*; Unregister-ScheduledTask .*cindycn-remote-daemon/);
  });

  it('maps input on a negative-origin display, releases before EOF, and rejects unknown bounds (#15119)', async () => {
    const logFile = path.join(tmpRoot, 'received-input.jsonl');
    const helperBin = path.join(tmpRoot, 'mock-native-input.fixture.cjs');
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

  it('shares in-flight macOS permission polls only within one service and retries after errors', async () => {
    const canControl = vi.fn(async () => false);
    const canCapture = vi.fn(async () => true);
    const service = new RemoteDesktopService({
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl, canCapture },
      getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    });
    try {
      const pair = await Promise.all([service.permissions(), service.permissions()]);
      expect(pair).toEqual(Array(2).fill({ capture: true, control: false }));
      expect(canCapture).toHaveBeenCalledTimes(1);
      expect(canControl).toHaveBeenCalledTimes(1);
      canControl.mockRejectedValueOnce(new Error('probe failed'));
      await expect(service.permissions()).rejects.toThrow('probe failed');
      canControl.mockResolvedValue(true);
      expect(await service.permissions()).toEqual({ capture: true, control: true });
      expect(canControl).toHaveBeenCalledTimes(3);
    } finally {
      service.dispose();
    }
  });

  it('checks darwin post-events permission, awaits ready handshake, and reports inject errors and timeouts', async () => {
    const argsLog = path.join(tmpRoot, 'check-args.jsonl');
    const modeFile = path.join(tmpRoot, 'helper-mode.txt');
    const helperBin = path.join(tmpRoot, 'mock-handshake-input.fixture.cjs');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--check') {
  fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
  process.stdout.write(args.includes('--post-events') ? 'ready\\n' : 'permission\\n');
  process.exit(0);
}
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'permission') {
  process.stdout.write('permission\\n');
  process.exit(0);
}
if (mode === 'early-exit') {
  process.exit(1);
}
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {
  if (mode === 'ack-error') process.stdout.write('error\\n');
  else if (mode === 'ack-hang') return;
  else process.stdout.write('ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const resolveDisplay = async (id: string) => ({
      id,
      name: 'Main',
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    });
    const bridge = new NativeInputBridge({
      binaryPath: helperBin,
      platform: 'darwin',
      startTimeoutMs: 500,
      ackTimeoutMs: 120,
      resolveDisplay,
    });

    expect(await bridge.canControl()).toBe(true);
    const recordedCheckArgs = JSON.parse((await fs.readFile(argsLog, 'utf8')).trim()) as string[];
    expect(recordedCheckArgs).toEqual(['--check', '--post-events']);

    const onPermissionFailure = vi.fn();
    await fs.writeFile(modeFile, 'permission', 'utf8');
    await expect(bridge.start('1', onPermissionFailure)).rejects.toThrow(
      'DESKTOP_ACCESSIBILITY_REQUIRED',
    );
    expect(onPermissionFailure).not.toHaveBeenCalled();

    const onExitFailure = vi.fn();
    await fs.writeFile(modeFile, 'early-exit', 'utf8');
    await expect(bridge.start('1', onExitFailure)).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    expect(onExitFailure).not.toHaveBeenCalled();

    const onAckError = vi.fn();
    await fs.writeFile(modeFile, 'ack-error', 'utf8');
    await bridge.start('1', onAckError);
    await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }])).resolves.toBe(false);
    expect(onAckError).toHaveBeenCalledOnce();
    await bridge.release();

    const onAckTimeout = vi.fn();
    await fs.writeFile(modeFile, 'ack-hang', 'utf8');
    await bridge.start('1', onAckTimeout);
    await expect(bridge.inject([{ kind: 'key', code: 'KeyB', down: true }])).resolves.toBe(false);
    expect(onAckTimeout).toHaveBeenCalledOnce();
    await bridge.release();
  });

  it('releases remote-daemon control on inject ack error so the viewer can cleanly reacquire', async () => {
    const modeFile = path.join(tmpRoot, 'service-helper-mode.txt');
    const helperBin = path.join(tmpRoot, 'mock-service-input.fixture.cjs');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] === '--check') {
  process.stdout.write('ready\\n');
  process.exit(0);
}
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
  process.stdout.write(mode === 'fail' ? 'error\\n' : 'ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.writeFile(modeFile, 'fail', 'utf8');
    const bridge = new NativeInputBridge({
      binaryPath: helperBin,
      platform: 'darwin',
      resolveDisplay: async (id) => ({ id, name: 'Main', x: 0, y: 0, width: 1920, height: 1080 }),
    });
    const service = new RemoteDesktopService({
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
        canControl: () => bridge.canControl(),
        startInput: (displayId, onFailure) => bridge.start(displayId, onFailure),
        stopInput: () => bridge.stop(),
        releaseInput: () => bridge.release(),
        injectInput: (events) => bridge.inject(events),
      },
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    });
    try {
      const started = (await service.handleRequest('viewer', {
        op: 'start',
        displayId: '1',
        control: true,
      })) as { lease: string; controlling: boolean };
      expect(started.controlling).toBe(true);
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }])).resolves.toBe(false);
      await expect(
        service.handleRequest('viewer', { op: 'heartbeat', lease: started.lease }),
      ).resolves.toEqual({ controlling: false });
      await fs.writeFile(modeFile, 'ok', 'utf8');
      await expect(
        service.handleRequest('viewer', { op: 'control', lease: started.lease, enabled: true }),
      ).resolves.toEqual({ controlling: true });
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: false }])).resolves.toBe(true);
    } finally {
      service.dispose();
      await bridge.release();
    }
  });

  it('serves concurrent multi-display leases with per-display input mapping and independent media teardown', async () => {
    const helperBin = path.join(tmpRoot, 'mock-multi-input.fixture.cjs');
    const logFile = path.join(tmpRoot, 'multi-input-log.txt');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] === '--check') {
  process.stdout.write('ready\\n');
  process.exit(0);
}
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
  process.stdout.write('ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const displays = [
      { id: '1', name: 'Left', x: 0, y: 0, width: 1920, height: 1080 },
      { id: '2', name: 'Right', x: 1920, y: 0, width: 2560, height: 1440 },
    ];
    const bridge = new NativeInputBridge({
      platform: 'darwin',
      binaryPath: helperBin,
      resolveDisplay: async (id) => displays.find((d) => d.id === id) ?? null,
    });
    const offerCalls: string[] = [];
    const stopCalls: Array<string | undefined> = [];
    const injectDone: Promise<boolean | void>[] = [];
    const fakeMedia = {
      offer: vi.fn(async (params: { lease: string }) => {
        offerCalls.push(params.lease);
        return `v=0\r\ns=${params.lease}\r\n`;
      }),
      ice: vi.fn(async (params: { attemptId?: string }) => ({
        attemptId: params.attemptId ?? '',
        complete: true,
        next: 0,
        candidates: [],
      })),
      stop: vi.fn(async (lease?: string) => {
        stopCalls.push(lease);
      }),
      retire: vi.fn(async () => {}),
      ping: vi.fn(async () => 'pong'),
      dispose: vi.fn(),
      setViewerHidden: vi.fn(async () => {}),
      setBackgroundViewing: vi.fn(async () => {}),
      sendChannelReply: vi.fn(),
      ensureStarted: vi.fn(async () => ({ pid: 1, protocol: 1 })),
      pushJpegFrame: vi.fn(() => true),
      pushH264Frame: vi.fn(),
      updateCursor: vi.fn(() => true),
      canAcceptVideoUpdate: vi.fn(() => true),
      onVideoDrain: vi.fn(() => () => {}),
    };
    const service = new RemoteDesktopService({
      adapter: {
        platform: 'darwin',
        listDisplays: async () => displays.map(({ id, name, width, height }) => ({ id, name, width, height })),
        canControl: async () => true,
        startInput: (displayId, onFailure, lease) => bridge.start(displayId, onFailure, lease),
        injectInput: (events, displayId) => {
          const result = bridge.inject(events, displayId);
          injectDone.push(result);
          return result;
        },
        stopInput: (lease, displayId) => bridge.stop(lease, displayId),
        releaseInput: () => bridge.release(),
      },
      mediaClient: fakeMedia as never,
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    });
    try {
      const caps = (await service.handleRequest('viewer', { op: 'capabilities' })) as { multiDisplay?: boolean };
      expect(caps.multiDisplay).toBe(true);

      const lease1 = (await service.handleRequest('viewer', {
        op: 'start',
        displayId: '1',
        multiDisplay: true,
        control: true,
      })) as { lease: string };
      const lease2 = (await service.handleRequest('viewer', {
        op: 'start',
        displayId: '2',
        multiDisplay: true,
        control: true,
      })) as { lease: string };

      expect(service.getActiveSummary()?.leases).toEqual([lease1.lease, lease2.lease]);

      await service.handleRequest('viewer', { op: 'offer', lease: lease1.lease, sdp: 'v=0', attemptId: 'a1' });
      await service.handleRequest('viewer', { op: 'offer', lease: lease2.lease, sdp: 'v=0', attemptId: 'a2' });
      expect(offerCalls).toEqual([lease1.lease, lease2.lease]);
      expect(stopCalls).toEqual([]);

      service.controller.input(lease1.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
      service.controller.input(lease2.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
      await Promise.all(injectDone);
      const logContent = await fs.readFile(logFile, 'utf8');
      const parsedMoves = logContent
        .trim()
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => JSON.parse(line) as Array<{ kind: string; x?: number; y?: number }>)
        .filter((e) => e.kind === 'move');
      expect(parsedMoves).toContainEqual({ kind: 'move', x: Math.round(0.5 * 1919), y: Math.round(0.5 * 1079) });
      expect(parsedMoves).toContainEqual({ kind: 'move', x: 1920 + Math.round(0.5 * 2559), y: Math.round(0.5 * 1439) });

      await service.handleRequest('viewer', { op: 'stop', lease: lease2.lease });
      expect(stopCalls).toEqual([lease2.lease]);
      expect(service.controller.hasLease(lease1.lease)).toBe(true);
      expect(service.getActiveSummary()?.leases).toBeUndefined();
      expect(service.getActiveSummary()?.lease).toBe(lease1.lease);

      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '1')).resolves.toBe(true);
      await expect(bridge.inject([{ kind: 'move', x: 0.5, y: 0.5 }], 'missing')).resolves.toBe(false);

      const logAfterLease2Stop = (await fs.readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Array<{ kind: string }>);
      const releaseCountAfterLease2Stop = logAfterLease2Stop.filter(
        (batch) => batch.length === 1 && batch[0]?.kind === 'release',
      ).length;
      expect(releaseCountAfterLease2Stop).toBe(1);

      bridge.stop('view-only-lease', '2');
      await expect(bridge.inject([{ kind: 'key', code: 'KeyB', down: true }], '1')).resolves.toBe(true);
      const logAfterViewOnlyStop = (await fs.readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Array<{ kind: string }>);
      expect(
        logAfterViewOnlyStop.filter((batch) => batch.length === 1 && batch[0]?.kind === 'release').length,
      ).toBe(1);

      const handleChannel = (
        service as unknown as {
          handleMediaChannelRequest(lease: string, id: string, raw: unknown): Promise<void>;
        }
      ).handleMediaChannelRequest.bind(service);
      await handleChannel(lease1.lease, 'req-disallowed', { op: 'stop', lease: lease1.lease });
      expect(fakeMedia.sendChannelReply).toHaveBeenLastCalledWith(lease1.lease, {
        type: 'reply',
        id: 'req-disallowed',
        ok: false,
        error: 'INVALID_REQUEST',
      });
      await handleChannel(lease1.lease, 'req-wrong-lease', { op: 'heartbeat', lease: lease2.lease });
      expect(fakeMedia.sendChannelReply).toHaveBeenLastCalledWith(lease1.lease, {
        type: 'reply',
        id: 'req-wrong-lease',
        ok: false,
        error: 'INVALID_REQUEST',
      });
      await handleChannel(lease1.lease, 'req-switch', {
        op: 'switchDisplay',
        lease: lease1.lease,
        displayId: '2',
      });
      expect(fakeMedia.sendChannelReply).toHaveBeenLastCalledWith(lease1.lease, {
        type: 'reply',
        id: 'req-switch',
        ok: false,
        error: 'DESKTOP_CHANNEL_UNSUPPORTED',
      });
      expect(stopCalls).toEqual([lease2.lease]);
    } finally {
      service.dispose();
      await bridge.release();
    }
  });

  it('notifies every lease sharing NativeInputBridge on unexpected child exit and respects stopped leases', async () => {
    const helperBin = path.join(tmpRoot, 'mock-shared-exit-input.fixture.cjs');
    const pidLog = path.join(tmpRoot, 'shared-exit-pids.txt');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] === '--check') {
  process.stdout.write('ready\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n');
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.includes('KeyX')) {
    process.exit(1);
  }
  process.stdout.write('ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const displays = [
      { id: '1', name: 'Left', x: 0, y: 0, width: 1920, height: 1080 },
      { id: '2', name: 'Right', x: 1920, y: 0, width: 2560, height: 1440 },
    ];
    const bridge = new NativeInputBridge({
      platform: 'darwin',
      binaryPath: helperBin,
      resolveDisplay: async (id) => displays.find((d) => d.id === id) ?? null,
    });
    try {
      const onFail1 = vi.fn();
      const onFail2 = vi.fn();
      await bridge.start('1', onFail1, 'lease-1');
      await bridge.start('2', onFail2, 'lease-2');

      const pidsFirstRun = (await fs.readFile(pidLog, 'utf8')).trim().split('\n');
      expect(pidsFirstRun).toHaveLength(1);

      await expect(bridge.inject([{ kind: 'key', code: 'KeyX', down: true }], '2')).resolves.toBe(
        false,
      );
      await vi.waitFor(() => {
        expect(onFail1).toHaveBeenCalledTimes(1);
        expect(onFail2).toHaveBeenCalledTimes(1);
      });
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '1')).resolves.toBe(
        false,
      );

      const onFail3 = vi.fn();
      const onFail4 = vi.fn();
      await bridge.start('1', onFail3, 'lease-3');
      await bridge.start('2', onFail4, 'lease-4');
      bridge.stop('lease-3', '1');

      await expect(bridge.inject([{ kind: 'key', code: 'KeyX', down: true }], '2')).resolves.toBe(
        false,
      );
      await vi.waitFor(() => {
        expect(onFail4).toHaveBeenCalledTimes(1);
      });
      expect(onFail3).not.toHaveBeenCalled();
    } finally {
      await bridge.release();
    }
  });

  it('cancels an in-flight fast-path start when stopped without respawning or disturbing sibling leases', async () => {
    const helperBin = path.join(tmpRoot, 'mock-fastpath-cancel-input.fixture.cjs');
    const pidLog = path.join(tmpRoot, 'fastpath-cancel-pids.txt');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] === '--check') {
  process.stdout.write('ready\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n');
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {
  process.stdout.write('ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const displays = [
      { id: '1', name: 'Left', x: 0, y: 0, width: 1920, height: 1080 },
      { id: '2', name: 'Right', x: 1920, y: 0, width: 2560, height: 1440 },
    ];
    let gateDisplay2: Promise<void> | null = null;
    let releaseDisplay2: (() => void) | null = null;
    let enteredDisplay2: (() => void) | null = null;
    const bridge = new NativeInputBridge({
      platform: 'darwin',
      binaryPath: helperBin,
      resolveDisplay: async (id) => {
        if (id === '2' && gateDisplay2) {
          enteredDisplay2?.();
          await gateDisplay2;
        }
        return displays.find((d) => d.id === id) ?? null;
      },
    });
    try {
      const onFail1 = vi.fn();
      await bridge.start('1', onFail1, 'lease-1');
      expect((await fs.readFile(pidLog, 'utf8')).trim().split('\n')).toHaveLength(1);

      let reached2 = new Promise<void>((resolve) => {
        enteredDisplay2 = resolve;
      });
      gateDisplay2 = new Promise<void>((resolve) => {
        releaseDisplay2 = resolve;
      });
      const lease2Start = bridge.start('2', vi.fn(), 'lease-2');
      await reached2;
      bridge.stop('lease-2', '2');
      releaseDisplay2!();
      await expect(lease2Start).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '1')).resolves.toBe(true);
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '2')).resolves.toBe(false);
      expect(onFail1).not.toHaveBeenCalled();
      expect((await fs.readFile(pidLog, 'utf8')).trim().split('\n')).toHaveLength(1);

      reached2 = new Promise<void>((resolve) => {
        enteredDisplay2 = resolve;
      });
      gateDisplay2 = new Promise<void>((resolve) => {
        releaseDisplay2 = resolve;
      });
      const lease3Start = bridge.start('2', vi.fn(), 'lease-3');
      await reached2;
      bridge.stop('lease-3', '2');
      bridge.stop('lease-1', '1');
      releaseDisplay2!();
      await expect(lease3Start).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '2')).resolves.toBe(false);
      expect((await fs.readFile(pidLog, 'utf8')).trim().split('\n')).toHaveLength(1);
    } finally {
      await bridge.release();
    }
  });

  it('does not resurrect a stopped lease when stop(lease) runs while NativeInputBridge.switchDisplay awaits resolveDisplay or release ack', async () => {
    const helperBin = path.join(tmpRoot, 'mock-switch-stop-input.fixture.cjs');
    const pidLog = path.join(tmpRoot, 'switch-stop-pids.txt');
    const holdFile = path.join(tmpRoot, 'hold-release.flag');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] === '--check') {
  process.stdout.write('ready\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n');
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.includes('"release"') && fs.existsSync(${JSON.stringify(holdFile)})) {
    const poll = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(holdFile)})) {
        clearInterval(poll);
        process.stdout.write('ok\\n');
      }
    }, 10);
    return;
  }
  process.stdout.write('ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const displays = [
      { id: '1', name: 'Left', x: 0, y: 0, width: 1920, height: 1080 },
      { id: '2', name: 'Right', x: 1920, y: 0, width: 2560, height: 1440 },
      { id: '3', name: 'Top', x: 0, y: -1080, width: 1920, height: 1080 },
    ];
    let gateDisplay3: Promise<void> | null = null;
    let releaseDisplay3: (() => void) | null = null;
    let enteredDisplay3: (() => void) | null = null;
    const bridge = new NativeInputBridge({
      platform: 'darwin',
      binaryPath: helperBin,
      resolveDisplay: async (id) => {
        if (id === '3' && gateDisplay3) {
          enteredDisplay3?.();
          await gateDisplay3;
        }
        return displays.find((d) => d.id === id) ?? null;
      },
    });
    try {
      await bridge.start('1', undefined, 'lease-1');
      await bridge.start('2', undefined, 'lease-2');

      const reached3 = new Promise<void>((resolve) => {
        enteredDisplay3 = resolve;
      });
      gateDisplay3 = new Promise<void>((resolve) => {
        releaseDisplay3 = resolve;
      });
      const switchDuringResolve = bridge.switchDisplay('3', 'lease-2');
      await reached3;
      bridge.stop('lease-2', '2');
      releaseDisplay3!();
      gateDisplay3 = null;
      await expect(switchDuringResolve).resolves.toBe(false);
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '1')).resolves.toBe(true);
      bridge.stop('lease-1', '1');
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '1')).resolves.toBe(false);

      await bridge.start('1', undefined, 'lease-3');
      await bridge.start('2', undefined, 'lease-4');
      await fs.writeFile(holdFile, '1', 'utf8');
      const switchDuringAck = bridge.switchDisplay('3', 'lease-4');
      await vi.waitFor(() => {
        expect((bridge as unknown as { queuedBytes: number }).queuedBytes).toBeGreaterThan(0);
      });
      bridge.stop('lease-4', '2');
      await fs.unlink(holdFile);
      await expect(switchDuringAck).resolves.toBe(false);
      bridge.stop('lease-3', '1');
      await expect(bridge.inject([{ kind: 'key', code: 'KeyA', down: true }], '1')).resolves.toBe(false);
    } finally {
      await fs.rm(holdFile, { force: true });
      await bridge.release();
    }
  });

  it('reports DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED with a sanitized log when the Windows input helper cannot open a locked desktop', async () => {
    const helperBin = path.join(tmpRoot, 'locked-input.fixture.cjs');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
if (process.argv[2] === '--lock-state') { process.stdout.write('locked\\n'); process.exit(0); }
process.stdout.write('error input_desktop 5\\n');
process.exit(0);
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = new NativeInputBridge({
      binaryPath: helperBin,
      platform: 'win32',
      resolveDisplay: async (id) => ({ id, name: 'Main', x: 0, y: 0, width: 1920, height: 1080 }),
    });
    try {
      await expect(bridge.start('1')).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      expect(warn).toHaveBeenCalledWith(
        '[cindy-remote-daemon] Windows input helper failed to start',
        {
          path: 'helper',
          lockState: 'locked',
          code: 'input_desktop/5',
          exitCode: 0,
        },
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('error input_desktop 5');
    } finally {
      warn.mockRestore();
      await bridge.release();
    }
  });

  it('reports DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED when the Windows input helper exits before ready on a locked desktop', async () => {
    const helperBin = path.join(tmpRoot, 'locked-exit-input.fixture.cjs');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
if (process.argv[2] === '--lock-state') { process.stdout.write('locked\\n'); process.exit(0); }
process.exit(1);
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const bridge = new NativeInputBridge({
      binaryPath: helperBin,
      platform: 'win32',
      resolveDisplay: async (id) => ({ id, name: 'Main', x: 0, y: 0, width: 1920, height: 1080 }),
    });
    try {
      await expect(bridge.start('1')).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
    } finally {
      await bridge.release();
    }
  });

  it('keeps DESKTOP_INPUT_UNAVAILABLE when the Windows input helper cannot open an unlocked desktop', async () => {
    const helperBin = path.join(tmpRoot, 'unlocked-input.fixture.cjs');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
if (process.argv[2] === '--lock-state') { process.stdout.write('unlocked\\n'); process.exit(0); }
process.stdout.write('error input_desktop 5\\n');
process.exit(0);
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const bridge = new NativeInputBridge({
      binaryPath: helperBin,
      platform: 'win32',
      resolveDisplay: async (id) => ({ id, name: 'Main', x: 0, y: 0, width: 1920, height: 1080 }),
    });
    try {
      await expect(bridge.start('1')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    } finally {
      await bridge.release();
    }
  });

  it('keeps DESKTOP_INPUT_UNAVAILABLE when the Windows input helper times out on a locked desktop', async () => {
    const helperBin = path.join(tmpRoot, 'locked-hang-input.fixture.cjs');
    await fs.writeFile(
      helperBin,
      `#!${process.execPath}
if (process.argv[2] === '--lock-state') { process.stdout.write('locked\\n'); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const bridge = new NativeInputBridge({
      binaryPath: helperBin,
      platform: 'win32',
      startTimeoutMs: 150,
      resolveDisplay: async (id) => ({ id, name: 'Main', x: 0, y: 0, width: 1920, height: 1080 }),
    });
    try {
      await expect(bridge.start('1')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    } finally {
      await bridge.release();
    }
  });
});
