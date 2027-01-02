import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MacStandbyRecovery, migrateMacStandby } from '../service/macStandby.js';
import { installPlatformService, type InstallServiceOptions, type ServiceCommandRunner } from '../service/serviceManager.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../upgrade/versionedStore.js';

let homeDir: string;
let options: InstallServiceOptions;
let unitPath: string;
let runCommand: ReturnType<typeof vi.fn<ServiceCommandRunner>>;
const target = 'gui/501/app.cindycn.remote-daemon';
const ok = { stdout: '', stderr: '' };
const missing = Object.assign(new Error('not found'), { code: 113 });

function failed(runs: number, interval = 2, exit = 'last terminating signal = Trace/BPT trap: 5') {
  return {
    stdout: [
      `\tpath = ${unitPath}`, '\tstate = spawn scheduled', `\tprogram = ${options.nodeExecutable ?? path.join(options.daemonRoot, 'state', 'node')}`,
      `\tminimum runtime = ${interval}`, `\truns = ${runs}`, `\t${exit}`, '\t\tstate = active',
    ].join('\n'),
    stderr: '',
  };
}

beforeEach(async () => {
  homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'standby mac-'));
  const sourceDir = path.join(homeDir, 'source');
  await fs.mkdir(path.join(sourceDir, 'native'), { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'native', 'node'), 'runtime');
  await fs.writeFile(path.join(sourceDir, 'daemon.mjs'), 'export {};');
  runCommand = vi.fn<ServiceCommandRunner>().mockResolvedValue(ok);
  options = {
    homeDir, daemonRoot: path.join(homeDir, 'service'), platform: 'darwin', brandSlug: 'cindycn',
    nodeExecutable: process.execPath, getUid: () => 501, runCommand, release: { version: '0.1.0', sourceDir },
    macStandby: { recovery: new MacStandbyRecovery(), authorized: () => true },
  };
  const installed = await installPlatformService({ ...options, registerWithOs: false });
  unitPath = installed.spec.unitPath;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(homeDir, { recursive: true, force: true });
});

it('migrates only distinct failed launches of the same active version and leaves further restarts to launchd', async () => {
  runCommand.mockResolvedValueOnce(failed(1)).mockResolvedValueOnce(failed(1))
    .mockResolvedValueOnce(failed(4, 2, 'last exit code = 23')).mockResolvedValueOnce(failed(4));
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await installPlatformService(options)).toMatchObject({ registered: true, deferred: true });
  }
  expect(await installPlatformService(options)).toMatchObject({ registered: true });
  expect(runCommand.mock.calls).toEqual([
    ...Array(4).fill(['launchctl', ['print', target]]),
    ['launchctl', ['bootout', target]],
    ['launchctl', ['bootstrap', 'gui/501', unitPath]],
  ]);
  const now = performance.now();
  vi.spyOn(performance, 'now').mockReturnValue(now + 120_000);
  for (const runs of [1, 2, 3]) {
    runCommand.mockResolvedValueOnce(failed(runs, 60));
    expect(await installPlatformService(options)).toMatchObject({ registered: true, deferred: true });
  }
  expect(runCommand.mock.calls.slice(6)).toEqual(Array(3).fill(['launchctl', ['print', target]]));
});

it('does not unload a running, recovered, unrecognized or differently owned job', async () => {
  const running = { ...ok, stdout: '\tstate = running\n\tpid = 234' };
  const foreign = { ...ok, stdout: failed(3).stdout.replace(unitPath, unitPath + '.other') };
  runCommand.mockResolvedValueOnce(failed(1)).mockResolvedValueOnce(running)
    .mockResolvedValueOnce(failed(2)).mockResolvedValueOnce(foreign)
    .mockResolvedValueOnce(failed(4, 2, 'last exit code = 0')).mockResolvedValueOnce(ok);
  for (const deferred of [true, false, true, false, false, false]) {
    expect(await installPlatformService(options)).toMatchObject({ registered: true, deferred });
  }
  runCommand.mockResolvedValueOnce(failed(5)).mockResolvedValueOnce(failed(6)).mockResolvedValueOnce(running);
  await installPlatformService(options);
  await installPlatformService(options);
  expect(runCommand.mock.calls).toEqual(Array(9).fill(['launchctl', ['print', target]]));
});

it('does not carry failed launches across active versions or restart after authorization expires', async () => {
  runCommand.mockResolvedValueOnce(failed(1)).mockResolvedValueOnce(failed(2))
    .mockResolvedValueOnce(failed(3)).mockImplementationOnce(async () => {
      options.macStandby!.authorized = () => false;
      return failed(3);
    });
  await installPlatformService(options);
  const store = new VersionedDaemonStore(options.daemonRoot);
  await fs.writeFile(store.paths.currentPointerFile, JSON.stringify({ version: '0.2.0' }));
  await installPlatformService(options);
  expect(runCommand).toHaveBeenCalledTimes(2);
  await installPlatformService(options);
  expect(runCommand.mock.calls).toEqual(Array(4).fill(['launchctl', ['print', target]]));
});

it('bounds missing job registration failures, retries after cooldown and permits explicit restart', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  runCommand.mockRejectedValueOnce(missing).mockRejectedValueOnce(new Error('registration failed'));
  await expect(installPlatformService(options)).rejects.toThrow('registration failed');
  now = 59_999;
  runCommand.mockRejectedValueOnce(missing);
  expect(await installPlatformService(options)).toMatchObject({ registered: false, deferred: true });
  now++;
  runCommand.mockRejectedValueOnce(missing);
  expect(await installPlatformService(options)).toMatchObject({ registered: true });
  await installPlatformService({ ...options, forceRestart: true });
  expect(runCommand.mock.calls.map(([, args]) => args[0])).toEqual([
    'print', 'bootstrap', 'print', 'print', 'bootstrap', 'bootout', 'bootstrap',
  ]);
});

it('stops retrying a failed job migration when standby is disabled during launchd teardown', async () => {
  let authorized = true;
  options.macStandby!.authorized = () => authorized;
  runCommand.mockResolvedValueOnce(failed(1)).mockResolvedValueOnce(failed(2))
    .mockResolvedValueOnce(failed(2)).mockResolvedValueOnce(ok).mockImplementationOnce(async () => {
      authorized = false;
      throw Object.assign(new Error('busy'), { code: 5 });
    });
  await installPlatformService(options);
  expect(await installPlatformService(options)).toMatchObject({ registered: false, deferred: true });
  expect(runCommand.mock.calls.map(([, args]) => args[0])).toEqual(['print', 'print', 'print', 'bootout', 'bootstrap']);
});

it('does not mistake unavailable launchctl state for a missing job', async () => {
  runCommand.mockRejectedValueOnce(new Error('timeout'));
  await expect(installPlatformService(options)).rejects.toThrow('REMOTE_DAEMON_JOB_QUERY_FAILED');
  expect(runCommand.mock.calls).toEqual([['launchctl', ['print', target]]]);
});

it.runIf(process.platform === 'darwin')('repairs only missing or non-executable managed files without reloading a registered job', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  const node = path.join(store.paths.stateDir, 'node');
  delete options.nodeExecutable;
  await fs.unlink(store.paths.supervisorFile);
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  runCommand.mockResolvedValue(failed(2, 60));
  await installPlatformService(options);
  expect(await fs.readFile(store.paths.supervisorFile, 'utf8')).toBe('export {};');
  expect(await fs.readFile(node, 'utf8')).toBe('runtime');
  const original = await fs.stat(node, { bigint: true });
  now += 60_000;
  await installPlatformService(options);
  expect((await fs.stat(node, { bigint: true })).ino).toBe(original.ino);
  await fs.chmod(node, 0o600);
  await installPlatformService(options);
  expect((await fs.stat(node)).mode & 0o777).toBe(0o600);
  now += 60_000;
  await installPlatformService(options);
  expect((await fs.stat(node)).mode & 0o777).toBe(0o700);
  await fs.unlink(store.paths.supervisorFile);
  await fs.unlink(node);
  now += 60_000;
  options.macStandby!.authorized = () => false;
  await installPlatformService(options);
  await expect(fs.access(store.paths.supervisorFile)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.access(node)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(runCommand.mock.calls).toEqual(Array(5).fill(['launchctl', ['print', target]]));
});

it.runIf(process.platform === 'darwin')('repairs missing startup files and reloads a job stuck after launchd reports EX_CONFIG', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  const node = path.join(store.paths.stateDir, 'node');
  delete options.nodeExecutable;
  await fs.unlink(store.paths.supervisorFile);
  runCommand.mockImplementation(async (_file, args) => args[0] === 'print'
    ? failed(2, 60, 'last exit code = 78: EX_CONFIG')
    : ok);
  const result = await installPlatformService(options);
  expect(await fs.readFile(store.paths.supervisorFile, 'utf8')).toBe('export {};');
  expect(await fs.readFile(node, 'utf8')).toBe('runtime');
  expect(runCommand.mock.calls).toEqual([
    ['launchctl', ['print', target]],
    ['launchctl', ['print', target]],
    ['launchctl', ['bootout', target]],
    ['launchctl', ['bootstrap', 'gui/501', unitPath]],
  ]);
  expect(result).toMatchObject({ registered: true });
  expect(result.deferred).not.toBe(true);
});

it('migrates a failed legacy job when launchd appends a symbolic name to the exit code', async () => {
  runCommand.mockResolvedValueOnce(failed(1, 2, 'last exit code = 78: EX_CONFIG'))
    .mockResolvedValueOnce(failed(1, 2, 'last exit code = 78: EX_CONFIG'));
  const result = await installPlatformService(options);
  expect(result).toMatchObject({ registered: true });
  expect(result.deferred).not.toBe(true);
  expect(runCommand.mock.calls).toEqual([
    ['launchctl', ['print', target]],
    ['launchctl', ['print', target]],
    ['launchctl', ['bootout', target]],
    ['launchctl', ['bootstrap', 'gui/501', unitPath]],
  ]);
});

const bundleEntry = 'CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon';

async function macInstallation() {
  const root = options.daemonRoot;
  const entry = path.join(root, 'current', bundleEntry);
  const supervisor = path.join(root, 'state', bundleEntry);
  const node = path.join(root, 'state', 'node');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, 'signed service', { mode: 0o755 });
  const legacy = { ...options, nodeExecutable: node, appBundleExecutable: entry, registerWithOs: false };
  const original = (await installPlatformService({ ...legacy, macStandby: undefined })).spec.content;
  const job = { pid: 225, program: node, authorized: true };
  const reserve = vi.fn(async (pid: number) => pid === 225);
  const launch = vi.fn(async (_args: string[]) => ok);
  runCommand.mockImplementation(async (file, args) => {
    if (file.endsWith('/codesign')) return { ...ok, stdout: 'designated => identifier "test"' };
    if (args[0] === 'print') return {
      ...ok, stdout: [`\tpath = ${unitPath}`, '\tstate = running', `\tpid = ${job.pid}`, `\tprogram = ${job.program}`].join('\n'),
    };
    return launch(args);
  });
  const migrate = () => migrateMacStandby({
    daemonRoot: root, homeDir, brandSlug: 'cindycn', uid: 501, runCommand,
    reserve, authorized: () => job.authorized,
  });
  return { legacy, supervisor, original, job, reserve, launch, migrate, entry };
}

it.runIf(process.platform !== 'win32')('starts the signed bundle independently of the active version on clean installs', async () => {
  const { legacy, supervisor, entry } = await macInstallation();
  runCommand.mockRejectedValueOnce(missing);
  const result = await installPlatformService({ ...legacy, registerWithOs: true });
  expect(result.registered).toBe(true);
  expect(result.spec.content).toContain(`<string>${supervisor}</string>`);
  expect(result.spec.content).toContain('CINDY_REMOTE_DAEMON_MAC_SUPERVISOR');
  expect(result.spec.content).not.toContain(legacy.nodeExecutable);
  expect(result.spec.content).not.toContain('supervisor.mjs');
  expect(result.spec.content).toContain(entry);
  expect(runCommand).toHaveBeenCalledWith(expect.stringContaining('/codesign'), [
    '--verify', '--strict', '-R', '=identifier "test"', expect.stringContaining('CindyRemoteDaemon.app'),
  ]);
  await fs.writeFile(entry, 'replacement');
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed service');
});

it.runIf(process.platform !== 'win32')('only replaces the matching idle Node job and tolerates asynchronous launchd teardown', async () => {
  const { migrate, job, supervisor, original, reserve, launch } = await macInstallation();
  reserve.mockResolvedValueOnce(false);
  expect(await migrate()).toBe('retry');
  expect(launch).not.toHaveBeenCalled();
  expect(await fs.readFile(unitPath, 'utf8')).toBe(original);
  launch.mockResolvedValueOnce(ok).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 5 }));
  expect(await migrate()).toBe('restarted');
  expect(reserve).toHaveBeenLastCalledWith(job.pid);
  expect(launch.mock.calls).toEqual([
    [['bootout', target]], [['bootstrap', 'gui/501', unitPath]], [['bootstrap', 'gui/501', unitPath]],
  ]);
  expect(await fs.readFile(unitPath, 'utf8')).toContain(supervisor);
  job.program = supervisor;
  expect(await migrate()).toBe('current');
  expect(reserve).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenCalledTimes(3);
});

it.runIf(process.platform !== 'win32')('preserves foreign services, replaced jobs and concurrent preference changes', async () => {
  const { migrate, job, original, reserve, launch } = await macInstallation();
  const node = job.program;
  job.program = node + '-other';
  expect(await migrate()).toBe('retry');
  expect(reserve).not.toHaveBeenCalled();
  job.program = node;
  reserve.mockImplementationOnce(async () => { job.pid++; return true; });
  expect(await migrate()).toBe('retry');
  expect(await fs.readFile(unitPath, 'utf8')).toBe(original);
  job.pid--;
  reserve.mockImplementationOnce(async () => { await fs.writeFile(unitPath, 'changed'); return true; });
  expect(await migrate()).toBe('retry');
  expect(await fs.readFile(unitPath, 'utf8')).toBe('changed');
  expect(launch).not.toHaveBeenCalled();
});

it.runIf(process.platform !== 'win32')('refuses an unverified copy before reserving or rewriting the job', async () => {
  const { migrate, original, reserve, launch, supervisor } = await macInstallation();
  const run = runCommand.getMockImplementation()!;
  runCommand.mockImplementation(async (file, args) => {
    if (args[0] === '--verify') throw new Error('identity mismatch');
    return run(file, args);
  });
  await expect(migrate()).rejects.toThrow('identity mismatch');
  await expect(fs.stat(supervisor)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(unitPath, 'utf8')).toBe(original);
  expect(reserve).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it.runIf(process.platform !== 'win32')('restores the original job on registration failure and never restarts a revoked job', async () => {
  const { migrate, job, original, launch } = await macInstallation();
  launch.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error('bootstrap failed'));
  await expect(migrate()).rejects.toThrow('bootstrap failed');
  expect(await fs.readFile(unitPath, 'utf8')).toBe(original);
  expect(launch.mock.calls).toEqual([
    [['bootout', target]], [['bootstrap', 'gui/501', unitPath]], [['bootstrap', 'gui/501', unitPath]],
  ]);
  launch.mockClear().mockImplementationOnce(async () => { job.authorized = false; return ok; });
  expect(await migrate()).toBe('retry');
  expect(launch.mock.calls).toEqual([[['bootout', target]]]);
});

async function legacyPermissionBundle() {
  const h = await macInstallation();
  expect(await h.migrate()).toBe('restarted');
  h.job.program = h.supervisor;
  h.reserve.mockClear();
  h.launch.mockClear();
  const icon = (entry: string) => path.resolve(entry, '../../Resources/RemoteDesktop.icns');
  await fs.mkdir(path.dirname(icon(h.entry)), { recursive: true });
  await fs.writeFile(icon(h.entry), 'branded icon');
  await fs.writeFile(h.entry, 'signed new build');
  const versionDir = await fs.realpath(path.join(options.daemonRoot, 'current'));
  const publish = async () => fs.writeFile(path.join(options.daemonRoot, 'state', 'daemon-endpoint.json'), JSON.stringify({
    instanceId: String(h.job.pid), activeVersionDir: versionDir, url: 'http://127.0.0.1:12345',
  }));
  await publish();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true, daemonVersion: path.basename(versionDir) }));
  h.launch.mockImplementation(async () => {
    h.job.pid++;
    await publish();
    return ok;
  });
  return { ...h, installedIcon: icon(h.supervisor) };
}

it.runIf(process.platform !== 'win32')('updates the old permission identity once, only while idle, preserving the launch path', async () => {
  const { reserve, supervisor, migrate, launch, installedIcon } = await legacyPermissionBundle();
  const plist = await fs.readFile(unitPath, 'utf8');
  reserve.mockResolvedValueOnce(false);
  expect(await migrate()).toBe('retry');
  expect(launch).not.toHaveBeenCalled();
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed service');
  expect(await migrate()).toBe('restarted');
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed new build');
  expect(await fs.readFile(installedIcon, 'utf8')).toBe('branded icon');
  expect(await fs.readFile(unitPath, 'utf8')).toBe(plist);
  expect(await migrate()).toBe('current');
  expect(launch.mock.calls).toEqual([[['kickstart', '-k', target]]]);
});

it.runIf(process.platform !== 'win32')('restores the signed bundle when the restart is rejected', async () => {
  const { migrate, launch, supervisor, installedIcon } = await legacyPermissionBundle();
  launch.mockRejectedValueOnce(new Error('registration'));
  await expect(migrate()).rejects.toThrow('registration');
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed service');
  await expect(fs.stat(installedIcon)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(launch).toHaveBeenCalledTimes(1);
});

it.runIf(process.platform !== 'win32')('rolls back a registered job that exits before serving requests', async () => {
  const { migrate, launch, supervisor } = await legacyPermissionBundle();
  const run = runCommand.getMockImplementation()!;
  launch.mockImplementationOnce(async () => {
    runCommand.mockImplementation((file, args) => args[0] === 'print'
      ? Promise.resolve({ ...failed(2, 10), stdout: failed(2, 10).stdout.replace(process.execPath, supervisor) })
      : run(file, args));
    return ok;
  });
  await expect(migrate()).rejects.toThrow('REMOTE_DAEMON_SUPERVISOR_NOT_READY');
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed service');
  expect(launch.mock.calls).toEqual([[['kickstart', '-k', target]], [['kickstart', '-k', target]]]);
});

it.runIf(process.platform !== 'win32')('keeps the job registered and avoids another restart when stopping during refresh', async () => {
  const { migrate, launch, job, supervisor } = await legacyPermissionBundle();
  launch.mockImplementationOnce(async () => { job.authorized = false; return ok; });
  expect(await migrate()).toBe('retry');
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed service');
  expect(launch.mock.calls).toEqual([[['kickstart', '-k', target]]]);
});

it.runIf(process.platform !== 'win32')('does not refresh an unverified or superseded supervisor', async () => {
  const { migrate, job, reserve, launch, supervisor } = await legacyPermissionBundle();
  const run = runCommand.getMockImplementation()!;
  runCommand.mockImplementationOnce(run).mockImplementationOnce(run).mockRejectedValueOnce(new Error('signature mismatch'));
  await expect(migrate()).rejects.toThrow('signature mismatch');
  expect(reserve).not.toHaveBeenCalled();
  reserve.mockImplementationOnce(async () => { job.pid++; return true; });
  expect(await migrate()).toBe('retry');
  reserve.mockImplementationOnce(async () => { job.authorized = false; return true; });
  expect(await migrate()).toBe('retry');
  expect(launch).not.toHaveBeenCalled();
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed service');
});

it.runIf(process.platform !== 'win32')('leaves the running service alone if the active release changes during reservation', async () => {
  const { migrate, reserve, launch, supervisor } = await legacyPermissionBundle();
  const next = path.join(options.daemonRoot, 'versions', '0.1.1');
  await fs.mkdir(next);
  reserve.mockImplementationOnce(async () => {
    const link = path.join(options.daemonRoot, 'current');
    await fs.unlink(link);
    await fs.symlink(next, link);
    return true;
  });
  expect(await migrate()).toBe('retry');
  expect(launch).not.toHaveBeenCalled();
  expect(await fs.readFile(supervisor, 'utf8')).toBe('signed service');
});

it('reports fixed standby service state codes without paths or launch details', async () => {
  const bundleRelative = path.join('CindyRemoteDaemon.app', 'Contents', 'MacOS', 'CindyRemoteDaemon');
  const bundleEntry = path.join(options.daemonRoot, 'versions', '0.1.0', bundleRelative);
  await fs.mkdir(path.dirname(bundleEntry), { recursive: true });
  await fs.writeFile(bundleEntry, 'signed service', { mode: 0o755 });
  const diagnostics: unknown[] = [];
  options.appBundleExecutable = path.join(options.daemonRoot, 'current', bundleRelative);
  options.macStandby = {
    recovery: new MacStandbyRecovery(diagnostic => diagnostics.push(diagnostic)),
    authorized: () => true,
  };
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const supervisor = path.join(options.daemonRoot, 'state', bundleRelative);
  const program = options.nodeExecutable!;
  const failedJob = (jobProgram: string, interval: number, runs: number) => ({
    stdout: [
      `\tpath = ${unitPath}`, '\tstate = spawn scheduled', `\tprogram = ${jobProgram}`,
      `\tminimum runtime = ${interval}`, `\truns = ${runs}`, '\tlast terminating signal = Trace/BPT trap: 5',
    ].join('\n'),
    stderr: '',
  });
  const queue: Array<{ stdout: string; stderr: string } | Error> = [
    failedJob(program, 2, 2),
    failedJob(program, 2, 2),
    failedJob(supervisor, 60, 1),
    { stdout: failedJob(program + '-other', 2, 1).stdout, stderr: '' },
    { stdout: ['\tpath = ' + unitPath, `\tprogram = ${program}`, '\tstate = running', '\tpid = 234'].join('\n'), stderr: '' },
    missing,
  ];
  runCommand.mockImplementation(async (file, args) => {
    if (file.endsWith('/codesign')) return { ...ok, stdout: 'designated => identifier "test"' };
    if (args[0] === 'print') {
      const status = queue.shift();
      if (!status) throw new Error('missing status');
      if (status instanceof Error) throw status;
      return status;
    }
    return ok;
  });
  for (let tick = 0; tick < 6; tick++) {
    await installPlatformService(options);
    now += 10000;
  }
  expect(diagnostics).toEqual([
    { stage: 'standby-state', code: 'failed-legacy-node' },
    { stage: 'standby-state', code: 'failed-supervisor' },
    { stage: 'standby-state', code: 'unknown' },
    { stage: 'standby-state', code: 'running' },
    { stage: 'standby-state', code: 'missing' },
  ]);
  const serialized = JSON.stringify(diagnostics);
  expect(serialized).not.toContain(homeDir);
  expect(serialized).not.toContain(options.daemonRoot);
  expect(serialized).not.toContain('runs');
  expect(serialized).not.toContain('pid');
  for (const diagnostic of diagnostics) {
    expect(Object.keys(diagnostic as object).sort()).toEqual(['code', 'stage']);
  }
});

it.runIf(process.platform !== 'win32')('replaces damaged macOS supervisor bundle when executable is missing or not executable', async () => {
  const { installMacSupervisor, macSupervisorExecutable } = await import('../service/macStandby.js');
  const bundleRelative = path.join('CindyRemoteDaemon.app', 'Contents', 'MacOS', 'CindyRemoteDaemon');
  const sourceEntry = path.join(options.daemonRoot, 'versions', '0.1.0', bundleRelative);
  await fs.mkdir(path.dirname(sourceEntry), { recursive: true });
  await fs.writeFile(sourceEntry, 'signed supervisor', { mode: 0o755 });

  const store = new VersionedDaemonStore(options.daemonRoot);
  const installedExec = macSupervisorExecutable(store.paths);
  await fs.mkdir(path.dirname(installedExec), { recursive: true });
  await fs.writeFile(installedExec, 'non-exec', { mode: 0o644 });

  runCommand.mockImplementation(async (file) =>
    file.endsWith('/codesign') ? { ...ok, stdout: 'designated => identifier "test"' } : ok,
  );

  await installMacSupervisor(store.paths, () => true, runCommand);
  expect(await fs.readFile(installedExec, 'utf8')).toBe('signed supervisor');

  await fs.unlink(installedExec);
  await installMacSupervisor(store.paths, () => true, runCommand);
  expect(await fs.readFile(installedExec, 'utf8')).toBe('signed supervisor');
});

it('re-stages and activates missing installedVersion when macOS launchd job is already loaded', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  await fs.rm(store.paths.currentLink, { force: true });
  await fs.rm(store.paths.currentPointerFile, { force: true });
  expect(await store.readActiveVersion()).toBeNull();

  runCommand.mockResolvedValueOnce({
    ...ok,
    stdout: [`\tpath = ${unitPath}`, `\tprogram = ${options.nodeExecutable}`, '\tstate = running', '\tpid = 234'].join('\n'),
  });

  const result = await installPlatformService(options);
  expect(result).toMatchObject({ installedVersion: '0.1.0', registered: true });
  expect(await store.readActiveVersion()).toBe('0.1.0');
});

it('restores newer or content-tagged recorded activeVersion and clears stale staged downgrade when active pointer is missing', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  const taggedVersion = '0.1.0.r1234abcd';
  const taggedDir = path.join(options.daemonRoot, 'versions', taggedVersion);
  await fs.mkdir(taggedDir, { recursive: true });
  await fs.writeFile(path.join(taggedDir, 'daemon.mjs'), '// content-tagged daemon\n');
  const record = await store.readUpgradeRecord();
  await store.writeUpgradeRecord({
    ...record,
    activeVersion: taggedVersion,
    stagedVersion: '0.1.0',
    stagedSha256: 'a'.repeat(64),
    stagedAt: Date.now(),
    pendingCommitVersion: null,
  });
  await fs.rm(store.paths.currentLink, { force: true });
  await fs.rm(store.paths.currentPointerFile, { force: true });
  expect(await store.readActiveVersion()).toBeNull();

  runCommand.mockResolvedValueOnce({
    ...ok,
    stdout: [`\tpath = ${unitPath}`, `\tprogram = ${options.nodeExecutable}`, '\tstate = running', '\tpid = 234'].join('\n'),
  });

  const result = await installPlatformService(options);
  expect(result).toMatchObject({ installedVersion: taggedVersion, registered: true });
  expect(await store.readActiveVersion()).toBe(taggedVersion);
  const after = await store.readUpgradeRecord();
  expect(after.stagedVersion).toBeNull();
  expect(after.stagedSha256).toBeNull();
});

it('preserves pending rollback metadata and content-tagged pending upgrades during restoreActivePointer', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  const vActive = '0.1.0.r1111aaaa';
  const vNextTag = '0.1.0.r2222bbbb';
  await fs.mkdir(path.join(options.daemonRoot, 'versions', vActive), { recursive: true });
  await fs.writeFile(path.join(options.daemonRoot, 'versions', vActive, 'daemon.mjs'), '// active\n');

  const clearPointer = async () => {
    await fs.rm(store.paths.currentLink, { force: true });
    await fs.rm(store.paths.currentPointerFile, { force: true });
  };

  const baseRecord = await store.readUpgradeRecord();
  await store.writeUpgradeRecord({
    ...baseRecord,
    activeVersion: vActive,
    stagedVersion: vActive,
    stagedSha256: 'b'.repeat(64),
    pendingCommitVersion: vActive,
    applyAttempts: 2,
  });
  await clearPointer();
  expect(await store.restoreActivePointer(vActive)).toBe(true);
  const afterPendingRollback = await store.readUpgradeRecord();
  expect(afterPendingRollback).toMatchObject({
    stagedVersion: vActive,
    stagedSha256: 'b'.repeat(64),
    pendingCommitVersion: vActive,
    applyAttempts: 2,
  });

  await store.writeUpgradeRecord({
    ...baseRecord,
    activeVersion: vActive,
    stagedVersion: vNextTag,
    stagedSha256: 'c'.repeat(64),
    pendingCommitVersion: null,
    applyAttempts: 0,
  });
  await clearPointer();
  expect(await store.restoreActivePointer(vActive)).toBe(true);
  const afterContentTagged = await store.readUpgradeRecord();
  expect(afterContentTagged).toMatchObject({
    stagedVersion: vNextTag,
    stagedSha256: 'c'.repeat(64),
  });

  await store.writeUpgradeRecord({
    ...baseRecord,
    activeVersion: '0.1.0',
    stagedVersion: vNextTag,
    stagedSha256: 'd'.repeat(64),
    pendingCommitVersion: null,
    applyAttempts: 0,
  });
  await clearPointer();
  expect(await store.restoreActivePointer('0.1.0')).toBe(true);
  const afterBaseToTag = await store.readUpgradeRecord();
  expect(afterBaseToTag).toMatchObject({
    stagedVersion: vNextTag,
    stagedSha256: 'd'.repeat(64),
  });

  await clearPointer();
  await store.writeUpgradeRecord({
    ...baseRecord,
    activeVersion: '0.2.0',
    pendingCommitVersion: null,
  });
  expect(await store.restoreActivePointer(vActive)).toBe(false);
  expect(await store.readActiveVersion()).toBeNull();
});

it('skips activating staged version when standby authorization is revoked during staging', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  await fs.rm(path.join(options.daemonRoot, 'versions', '0.1.0'), { recursive: true, force: true });
  await fs.rm(store.paths.currentLink, { force: true });
  await fs.rm(store.paths.currentPointerFile, { force: true });
  expect(await store.readActiveVersion()).toBeNull();

  let checks = 0;
  const auth = () => ++checks <= 4;
  runCommand.mockResolvedValueOnce({
    ...ok,
    stdout: [`\tpath = ${unitPath}`, `\tprogram = ${options.nodeExecutable}`, '\tstate = running', '\tpid = 234'].join('\n'),
  });

  const result = await installPlatformService({
    ...options,
    macStandby: { ...options.macStandby!, authorized: auth },
  });
  expect(result).toMatchObject({ installedVersion: null, registered: true, deferred: true });
  expect(await store.readActiveVersion()).toBeNull();
});

it('does not downgrade active version when restoreLatestActivePointer sees an already-active or newer recorded version', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  const vNewer = '0.2.0';
  await fs.mkdir(path.join(options.daemonRoot, 'versions', vNewer), { recursive: true });
  await fs.writeFile(path.join(options.daemonRoot, 'versions', vNewer, 'daemon.mjs'), '// newer\n');

  const baseRecord = await store.readUpgradeRecord();
  await store.writeUpgradeRecord({ ...baseRecord, activeVersion: vNewer, pendingCommitVersion: null });
  await fs.rm(store.paths.currentLink, { force: true });
  await fs.rm(store.paths.currentPointerFile, { force: true });

  expect(await store.restoreLatestActivePointer('0.1.0')).toEqual({ status: 'restored', version: vNewer });
  expect(await store.restoreLatestActivePointer('0.1.0')).toEqual({ status: 'already-active', version: vNewer });
  expect(await store.readActiveVersion()).toBe(vNewer);

  const lockPath = `${store.paths.upgradeStateFile}.lock`;
  await fs.writeFile(lockPath, JSON.stringify({ pid: 999_999_999, token: 'dead-lock' }), 'utf8');
  let activeInCritical = 0;
  let maxConcurrent = 0;
  let enteredFirst!: () => void;
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let enteredCount = 0;
  const runCritical = () =>
    (store as unknown as { withUpgradeRecordLock: <T>(op: () => Promise<T>) => Promise<T> }).withUpgradeRecordLock(async () => {
      activeInCritical += 1;
      maxConcurrent = Math.max(maxConcurrent, activeInCritical);
      enteredCount += 1;
      if (enteredCount === 1) {
        enteredFirst();
        await firstGate;
      }
      activeInCritical -= 1;
    });
  const pending = Promise.all([runCritical(), runCritical(), runCritical()]);
  await firstEntered;
  await Promise.resolve();
  expect(activeInCritical).toBe(1);
  releaseFirst();
  await pending;
  expect(maxConcurrent).toBe(1);
  expect(enteredCount).toBe(3);

  const recoverySha = await computeDirectorySha256(options.release!.sourceDir);
  await store.writeUpgradeRecord({
    ...baseRecord,
    activeVersion: vNewer,
    stagedVersion: null,
    stagedSha256: null,
    stagedAt: null,
    pendingCommitVersion: null,
  });
  const skippedStage = await store.stageVersion({
    version: '0.1.0',
    sourceDir: options.release!.sourceDir,
    expectedSha256: recoverySha,
    runningVersion: '0.0.0',
    requireNoActivePointer: true,
  });
  expect(skippedStage.stagedVersion).toBeNull();
  expect((await store.readUpgradeRecord()).stagedVersion).toBeNull();
});

it('adopts a concurrently appearing active pointer before staging an unstageable bundled release', async () => {
  const store = new VersionedDaemonStore(options.daemonRoot);
  const vNewer = '0.2.0';
  await fs.mkdir(path.join(options.daemonRoot, 'versions', vNewer), { recursive: true });
  await fs.writeFile(path.join(options.daemonRoot, 'versions', vNewer, 'daemon.mjs'), '// newer\n');
  await fs.rm(store.paths.currentLink, { force: true });
  await fs.rm(store.paths.currentPointerFile, { force: true });
  const baseRecord = await store.readUpgradeRecord();
  await store.writeUpgradeRecord({
    ...baseRecord,
    activeVersion: null,
    stagedVersion: '0.1.0',
    stagedSha256: 'e'.repeat(64),
    stagedAt: Date.now(),
    pendingCommitVersion: null,
    rolledBackRelease: { version: '0.1.0', sha256: 'f'.repeat(64) },
  });

  const origRestore = VersionedDaemonStore.prototype.restoreLatestActivePointer;
  let injected = false;
  vi.spyOn(VersionedDaemonStore.prototype, 'restoreLatestActivePointer').mockImplementation(async function (
    this: VersionedDaemonStore,
    fallbackVersion: string,
    authorized?: () => boolean,
  ) {
    if (!injected) {
      injected = true;
      await fs.writeFile(this.paths.currentPointerFile, JSON.stringify({ version: vNewer }));
      return { status: 'missing' as const, version: null };
    }
    return origRestore.call(this, fallbackVersion, authorized);
  });

  runCommand.mockResolvedValueOnce({
    ...ok,
    stdout: [`\tpath = ${unitPath}`, `\tprogram = ${options.nodeExecutable}`, '\tstate = running', '\tpid = 234'].join('\n'),
  });

  const result = await installPlatformService({
    ...options,
    release: {
      version: '0.1.0',
      sourceDir: path.join(homeDir, 'missing-bundled-source'),
      sha256: 'f'.repeat(64),
    },
  });
  expect(result).toMatchObject({ installedVersion: vNewer, registered: true });
  expect(await store.readActiveVersion()).toBe(vNewer);
  expect((await store.readUpgradeRecord()).stagedVersion).toBeNull();

  const directAdopted = await store.stageVersion({
    version: '0.1.0',
    sourceDir: path.join(homeDir, 'missing-bundled-source'),
    expectedSha256: 'f'.repeat(64),
    runningVersion: '0.0.0',
    requireNoActivePointer: true,
  });
  expect(directAdopted.stagedVersion).toBeNull();
});
