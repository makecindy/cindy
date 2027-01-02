import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { bootstrapAfterMacBootout, installMacSupervisor, macSupervisorExecutable, type MacStandbyRecovery } from './macStandby.js';
import { buildRemoteDaemonPaths } from '../paths.js';
import { createWindowsTaskMigrationLog, type WindowsTaskMigrationCode, type WindowsTaskMigrationFailure, type WindowsTaskMigrationStage } from '../platform/windowsDiagnostics.js';
import {
  computeDirectorySha256,
  VersionedDaemonStore,
} from '../upgrade/versionedStore.js';
import {
  buildPlatformServiceSpec,
  buildWindowsTaskConfig,
  classifyWindowsTaskMigrationOutput,
  WINDOWS_LAUNCHER,
  WINDOWS_TASK_LAUNCHER,
  WINDOWS_TASK_RETRY_EXIT_CODE,
  type PlatformServiceSpec,
} from './platformService.js';

const execFileAsync = promisify(execFile);
const WINDOWS_TASK_RETRY_DELAY_MS = 500;

function toHostFsPath(unitPath: string, targetPlatform: NodeJS.Platform): string {
  if (targetPlatform === 'win32' && process.platform !== 'win32') {
    return unitPath.replace(/\\/g, '/');
  }
  return unitPath;
}

export type ServiceCommandRunner = (
  file: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

const serviceCommands = new AbortController();
export const stopServiceCommands = (): void => serviceCommands.abort();

export const runServiceCommand: ServiceCommandRunner = async (file, args) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 256 * 1024,
    signal: serviceCommands.signal,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

export interface InstallServiceOptions {
  daemonRoot: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  nodeExecutable?: string;
  brandSlug?: string;
  appBundleExecutable?: string;
  release?: {
    version: string;
    sourceDir: string;
    sha256?: string;
  };
  registerWithOs?: boolean;
  forceRestart?: boolean;
  macStandby?: { recovery: MacStandbyRecovery; authorized: () => boolean };
  runCommand?: ServiceCommandRunner;
  getUid?: () => number;
}

export interface InstallServiceResult {
  spec: PlatformServiceSpec;
  installedVersion: string | null;
  registered: boolean;
  deferred?: boolean;
}

export async function installDaemonSupervisor(store: VersionedDaemonStore): Promise<void> {
  const source = path.join(store.paths.currentLink, 'daemon.mjs');
  try {
    await fs.copyFile(source, store.paths.supervisorFile, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

async function sameRuntimeBytes(runtime: string, source: string, size: number): Promise<boolean> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
  const installed = await fs.open(runtime, flags);
  let bundled: fs.FileHandle | undefined;
  try {
    bundled = await fs.open(source, flags);
    const chunkSize = Math.min(size, 1024 * 1024);
    const current = Buffer.allocUnsafe(chunkSize);
    const expected = Buffer.allocUnsafe(chunkSize);
    for (let offset = 0; offset < size; offset += chunkSize) {
      const length = Math.min(chunkSize, size - offset);
      const [left, right] = await Promise.all([
        installed.read(current, 0, length, offset),
        bundled.read(expected, 0, length, offset),
      ]);
      if (left.bytesRead !== length || right.bytesRead !== length) return false;
      if (!current.subarray(0, length).equals(expected.subarray(0, length))) return false;
    }
    return true;
  } finally {
    await Promise.all([installed.close(), bundled?.close()]);
  }
}

export async function installSupervisorRuntime(store: VersionedDaemonStore): Promise<string> {
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const runtime = path.join(store.paths.stateDir, name);
  const source = path.join(store.paths.currentLink, 'native', name);
  const bundled = await fs.lstat(source);
  if (!bundled.isFile()) throw new Error('REMOTE_DAEMON_RUNTIME_INVALID');
  const installed = await fs.lstat(runtime).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (installed?.isFile() && installed.size > 0) {
    if (process.platform === 'win32') return runtime;
    if (
      installed.size === bundled.size &&
      installed.nlink === 1 &&
      (installed.mode & 0o7777) === 0o700 &&
      await sameRuntimeBytes(runtime, source, bundled.size)
    ) return runtime;
  }
  const temporary = runtime + '.' + process.pid + '.tmp';
  try {
    await fs.copyFile(source, temporary);
    if (process.platform !== 'win32') await fs.chmod(temporary, 0o700);
    await fs.rename(temporary, runtime);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return runtime;
}

async function installWindowsLauncher(store: VersionedDaemonStore, release?: InstallServiceOptions['release']) {
  const target = path.join(store.paths.stateDir, WINDOWS_TASK_LAUNCHER);
  const installed = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (installed?.isFile() && installed.size > 0) return;
  const sourceDir = release?.sourceDir ?? store.paths.currentLink;
  if (release?.sha256 && await computeDirectorySha256(sourceDir) !== release.sha256.toLowerCase()) {
    throw new Error('REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH');
  }
  const source = path.join(sourceDir, 'native', WINDOWS_LAUNCHER);
  const stat = await fs.lstat(source);
  if (!stat.isFile() || !stat.size) throw new Error('REMOTE_DAEMON_LAUNCHER_INVALID');
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    await fs.copyFile(source, temporary);
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

const windowsTaskMigrationFailures = new WeakMap<Error, { failure: WindowsTaskMigrationFailure; written: boolean }>();

export function wasWindowsTaskMigrationFailureLogged(error: unknown): boolean {
  return error instanceof Error && windowsTaskMigrationFailures.get(error)?.written === true;
}

function classifyLauncherError(error: unknown): WindowsTaskMigrationCode {
  if (error instanceof Error) {
    if (error.message === 'REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH') return 'DIGEST_MISMATCH';
    if (error.message === 'REMOTE_DAEMON_LAUNCHER_INVALID') return 'LAUNCHER_INVALID';
  }
  return 'IO_ERROR';
}

function isWindowsTaskRetryExit(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === WINDOWS_TASK_RETRY_EXIT_CODE;
}

export function describeWindowsTaskMigrationFailure(error: unknown): WindowsTaskMigrationFailure {
  if (error instanceof Error) {
    const recorded = windowsTaskMigrationFailures.get(error);
    if (recorded) return recorded.failure;
    if (error.message === 'REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH') return { stage: 'launcher', code: 'DIGEST_MISMATCH' };
    if (error.message === 'REMOTE_DAEMON_LAUNCHER_INVALID') return { stage: 'launcher', code: 'LAUNCHER_INVALID' };
    const code = (error as { code?: unknown }).code;
    if (code === WINDOWS_TASK_RETRY_EXIT_CODE) return { stage: 'command', code: 'RETRY_EXHAUSTED' };
    if (typeof code === 'number') return { stage: 'command', code: 'COMMAND_FAILED' };
  }
  return { stage: 'command', code: 'UNKNOWN' };
}

export async function migrateWindowsDaemonTask(options: {
  daemonRoot: string;
  brandSlug?: string;
  release: NonNullable<InstallServiceOptions['release']>;
  authorized: () => boolean;
  runCommand?: ServiceCommandRunner;
}) {
  const store = new VersionedDaemonStore(options.daemonRoot);
  const report = createWindowsTaskMigrationLog(store.paths.logsDir);
  const nodeExecutable = path.join(store.paths.stateDir, 'node.exe');
  const task = buildWindowsTaskConfig({
    daemonRoot: options.daemonRoot, nodeExecutable, brandSlug: options.brandSlug,
  });
  const spec = buildPlatformServiceSpec({
    platform: 'win32', homeDir: os.homedir(), daemonRoot: options.daemonRoot,
    nodeExecutable, brandSlug: options.brandSlug,
  });
  const reportFailure = async (error: unknown, stage: WindowsTaskMigrationStage, code: WindowsTaskMigrationCode) => {
    const record = { failure: { stage, code }, written: false };
    await report(stage, code, () => { record.written = true; });
    if (error instanceof Error) windowsTaskMigrationFailures.set(error, record);
  };
  if (!options.authorized()) {
    await report('authorize', 'ABORTED');
    return;
  }
  try {
    await installWindowsLauncher(store, options.release);
  } catch (error) {
    await reportFailure(error, 'launcher', classifyLauncherError(error));
    throw error;
  }
  if (!options.authorized()) {
    await report('authorize', 'ABORTED');
    return;
  }
  const unitPath = toHostFsPath(spec.unitPath, 'win32');
  const temporary = path.join(store.paths.stateDir, randomUUID() + '.ps1');
  try {
    try {
      await fs.writeFile(temporary, spec.content, { flag: 'wx' });
    } catch (error) {
      await reportFailure(error, 'script', 'IO_ERROR');
      throw error;
    }
    if (!options.authorized()) {
      await report('authorize', 'ABORTED');
      return;
    }
    const migrate = () => (options.runCommand ?? runServiceCommand)('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', temporary, '-MigrateOnly',
    ]);
    let result: { stdout: string; stderr: string };
    try {
      result = await migrate();
    } catch (error) {
      if (!isWindowsTaskRetryExit(error)) {
        await reportFailure(error, 'command', 'COMMAND_FAILED');
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, WINDOWS_TASK_RETRY_DELAY_MS));
      if (!options.authorized()) {
        await report('authorize', 'ABORTED');
        return;
      }
      try {
        result = await migrate();
      } catch (retryError) {
        await reportFailure(retryError, 'command', isWindowsTaskRetryExit(retryError) ? 'RETRY_EXHAUSTED' : 'COMMAND_FAILED');
        throw retryError;
      }
    }
    await report('result', classifyWindowsTaskMigrationOutput(result.stdout, task));
    if (options.authorized()) {
      try {
        await fs.rename(temporary, unitPath);
      } catch (error) {
        await reportFailure(error, 'registration', 'IO_ERROR');
        throw error;
      }
    }
  } finally {
    try {
      await fs.rm(temporary, { force: true });
    } catch (error) {
      await reportFailure(error, 'cleanup', 'IO_ERROR');
      throw error;
    }
  }
}

async function repairStandbyFiles(store: VersionedDaemonStore, managedNode: string | undefined, authorized: () => boolean) {
  const inspect = (file: string) => fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!await inspect(store.paths.supervisorFile) && authorized()) await installDaemonSupervisor(store);
  if (!managedNode) return;
  const runtime = await inspect(managedNode);
  if (runtime?.isFile() && runtime.size > 0 && (runtime.mode & 0o500) === 0o500) return;
  if (authorized()) await installSupervisorRuntime(store);
}

export async function installPlatformService(
  options: InstallServiceOptions,
): Promise<InstallServiceResult> {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const runCommand = options.runCommand ?? runServiceCommand;
  const store = new VersionedDaemonStore(options.daemonRoot);
  await store.ensureLayout();

  const existingActiveVersion = await store.readActiveVersion();
  const alreadyInstalled = existingActiveVersion !== null;
  let installedVersion = existingActiveVersion;
  const macApp = platform === 'darwin' && options.appBundleExecutable && options.macStandby
    ? macSupervisorExecutable(store.paths) : undefined;
  const serviceSpec = (nodeExecutable: string) => buildPlatformServiceSpec({
    platform,
    homeDir,
    daemonRoot: options.daemonRoot,
    nodeExecutable,
    appBundleExecutable: options.appBundleExecutable,
    macSupervisorExecutable: macApp,
    brandSlug: options.brandSlug,
  });

  const standby = platform === 'darwin' && options.registerWithOs !== false && !options.forceRestart
    ? options.macStandby : undefined;
  const domain = platform === 'darwin' ? `gui/${options.getUid?.() ?? process.getuid?.() ?? 501}` : '';
  const macNode = options.nodeExecutable ?? path.join(store.paths.stateDir, 'node');
  const job = standby && {
    spec: serviceSpec(macNode), executable: macApp ?? macNode, legacyExecutable: macApp ? macNode : undefined, runCommand, domain,
    version: installedVersion ?? options.release?.version ?? null,
  };
  const plan = standby && job && await standby.recovery.plan(job);
  if (job && standby) {
    const { authorized, recovery } = standby;
    if (!authorized() || plan === 'cooldown') return { spec: job.spec, installedVersion, registered: false, deferred: true };
    if (plan === 'observe' || plan === 'wait' || plan === 'scheduled') {
      if (plan !== 'observe') {
        if (!installedVersion && options.release && authorized()) {
          const restored = await store.restoreLatestActivePointer(options.release.version, authorized);
          if (restored.status === 'restored' || restored.status === 'already-active') {
            installedVersion = restored.version;
          } else if (restored.status === 'missing' && authorized()) {
            const adoptConcurrentActive = async (): Promise<string | null> => {
              if ((await store.readActiveVersion()) === null) return null;
              const rechecked = await store.restoreLatestActivePointer(options.release!.version, authorized);
              return rechecked.status === 'restored' || rechecked.status === 'already-active'
                ? rechecked.version
                : await store.readActiveVersion();
            };
            const concurrentActive = await adoptConcurrentActive();
            if (concurrentActive !== null) {
              installedVersion = concurrentActive;
            } else {
              const sha256 =
                options.release.sha256 ?? (await computeDirectorySha256(options.release.sourceDir));
              if (authorized()) {
                const activeAfterHash = await adoptConcurrentActive();
                if (activeAfterHash !== null) {
                  installedVersion = activeAfterHash;
                } else {
                  await store.stageVersion({
                    version: options.release.version,
                    sourceDir: options.release.sourceDir,
                    expectedSha256: sha256,
                    runningVersion: '0.0.0',
                    requireNoActivePointer: true,
                  });
                  if (authorized()) {
                    try {
                      await store.activateStagedVersion('0.0.0', authorized, {
                        requireNoActivePointer: true,
                      });
                      installedVersion = options.release.version;
                    } catch (error) {
                      if (error instanceof Error && error.message === 'ACTIVE_POINTER_ALREADY_SET') {
                        installedVersion = await store.readActiveVersion();
                      } else if (!(error instanceof Error && error.message === 'ACTIVATION_ABORTED_BUSY' && !authorized())) {
                        throw error;
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (installedVersion && recovery.shouldCheckFiles(installedVersion)) {
          if (macApp && !recovery.needsNodeRuntime) await installMacSupervisor(store.paths, authorized, runCommand);
          else await repairStandbyFiles(store, options.nodeExecutable ? undefined : macNode, authorized);
        }
      }
      return { spec: job.spec, installedVersion, registered: true, deferred: plan === 'scheduled' || !authorized() };
    }
  }

  if (options.release && !installedVersion) {
    const sha256 =
      options.release.sha256 ?? (await computeDirectorySha256(options.release.sourceDir));
    await store.stageVersion({
      version: options.release.version,
      sourceDir: options.release.sourceDir,
      expectedSha256: sha256,
      runningVersion: '0.0.0',
    });
    await store.activateStagedVersion('0.0.0');
    installedVersion = options.release.version;
  }

  if (macApp) await installMacSupervisor(store.paths, options.macStandby!.authorized, runCommand);
  else await installDaemonSupervisor(store);

  const nodeExecutable = macApp ? macNode : options.nodeExecutable ?? await installSupervisorRuntime(store);
  const spec = job?.spec ?? serviceSpec(nodeExecutable);

  if (platform === 'win32') await installWindowsLauncher(store, alreadyInstalled ? options.release : undefined);
  const hostUnitPath = toHostFsPath(spec.unitPath, platform);
  await fs.mkdir(path.dirname(hostUnitPath), { recursive: true });
  if (standby && !standby.authorized()) return { spec, installedVersion, registered: false, deferred: true };
  await fs.writeFile(hostUnitPath, spec.content, { encoding: 'utf8', mode: 0o644 });

  if (options.registerWithOs === false) {
    return { spec, installedVersion, registered: false };
  }

  if (platform === 'darwin') {
    if (standby && job) {
      if (plan === 'migrate') {
        if (await store.readActiveVersion() !== job.version || !await standby.recovery.stillFailing(job) || !standby.authorized()) {
          return { spec, installedVersion, registered: false, deferred: true };
        }
        await runCommand('launchctl', ['bootout', `${domain}/${spec.serviceName}`]);
        if (!await bootstrapAfterMacBootout(job, standby.authorized)) {
          return { spec, installedVersion, registered: false, deferred: true };
        }
      } else {
        if (!standby.authorized()) return { spec, installedVersion, registered: false, deferred: true };
        await runCommand('launchctl', ['bootstrap', domain, spec.unitPath]);
      }
    } else if (!alreadyInstalled || options.forceRestart) {
      await runCommand('launchctl', ['bootout', `${domain}/${spec.serviceName}`]).catch(() => {});
      await runCommand('launchctl', ['bootstrap', domain, spec.unitPath]);
    } else {
      await runCommand('launchctl', ['bootstrap', domain, spec.unitPath]).catch(() => {});
    }
  } else if (platform === 'linux') {
    await runCommand('systemctl', ['--user', 'daemon-reload']);
    await runCommand('systemctl', ['--user', 'enable', '--now', spec.serviceName]);
  } else if (platform === 'win32') {
    await runCommand('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      spec.unitPath,
    ]);
  }

  return { spec, installedVersion, registered: true };
}

export async function restartPlatformService(options: {
  daemonRoot: string;
  platform?: NodeJS.Platform;
  brandSlug?: string;
  runCommand?: ServiceCommandRunner;
  getUid?: () => number;
}): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const runCommand = options.runCommand ?? runServiceCommand;
  const { serviceName } = buildPlatformServiceSpec({
    platform, homeDir: os.homedir(), daemonRoot: options.daemonRoot, nodeExecutable: process.execPath, brandSlug: options.brandSlug,
  });
  const restart = platform === 'darwin'
    ? runCommand('launchctl', ['kill', 'SIGTERM', `gui/${options.getUid?.() ?? process.getuid?.() ?? 501}/${serviceName}`])
    : platform === 'linux'
      ? runCommand('systemctl', ['--user', 'restart', serviceName])
      : runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
          "$ErrorActionPreference = 'Stop'",
          `Stop-ScheduledTask -TaskName '${serviceName}'`,
          `foreach ($i in 1..50) { if ((Get-ScheduledTask -TaskName '${serviceName}').State -ne 'Running') { break }; Start-Sleep -Milliseconds 200 }`,
          `Start-ScheduledTask -TaskName '${serviceName}'`,
        ].join('; ')]);
  return restart.then(() => true, () => false);
}

export async function uninstallPlatformService(options: {
  fromManagedDaemon?: boolean;
  daemonRoot: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  nodeExecutable?: string;
  brandSlug?: string;
  runCommand?: ServiceCommandRunner;
  getUid?: () => number;
}): Promise<PlatformServiceSpec> {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const runCommand = options.runCommand ?? runServiceCommand;
  const spec = buildPlatformServiceSpec({
    platform,
    homeDir,
    daemonRoot: options.daemonRoot,
    nodeExecutable: options.nodeExecutable ?? process.execPath,
    brandSlug: options.brandSlug,
  });

  if (platform === 'darwin') {
    const uid = options.getUid ? options.getUid() : (process.getuid?.() ?? 501);
    await fs.rm(spec.unitPath, { force: true });
    await runCommand('launchctl', ['bootout', `gui/${uid}/${spec.serviceName}`]).catch(() => {});
  } else if (platform === 'linux') {
    await runCommand('systemctl', ['--user', 'disable', '--now', spec.serviceName]).catch(() => {});
    await runCommand('systemctl', ['--user', 'daemon-reload']).catch(() => {});
  } else if (platform === 'win32') {
    const stop = options.fromManagedDaemon ? '' :
      `Stop-ScheduledTask -TaskName '${spec.serviceName}' -ErrorAction SilentlyContinue; `;
    await runCommand('powershell.exe', [
      '-NoProfile',
      '-Command',
      stop + `Unregister-ScheduledTask -TaskName '${spec.serviceName}' -Confirm:$false`,
    ]).catch(() => {});
  }

  await fs.rm(toHostFsPath(spec.unitPath, platform), { force: true }).catch(() => {});
  return spec;
}

export function spawnDetachedCurrentDaemon(options: {
  daemonRoot: string;
  nodeExecutable?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
}): { pid: number | undefined; entryPath: string } {
  const paths = buildRemoteDaemonPaths(options.daemonRoot);
  const entryPath = paths.supervisorFile;
  const args = [entryPath, 'supervise', '--root', paths.root];
  if (options.extraArgs?.length) args.push(...options.extraArgs);

  const child = spawn(options.nodeExecutable ?? process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ...options.env,
      CINDY_REMOTE_DAEMON_ROOT: paths.root,
    },
  });
  child.on('error', () => {});
  child.unref();
  return { pid: child.pid, entryPath };
}
