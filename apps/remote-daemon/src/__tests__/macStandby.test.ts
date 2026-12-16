import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MacStandbyRecovery } from '../service/macStandby.js';
import { installPlatformService, type InstallServiceOptions, type ServiceCommandRunner } from '../service/serviceManager.js';
import { VersionedDaemonStore } from '../upgrade/versionedStore.js';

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
