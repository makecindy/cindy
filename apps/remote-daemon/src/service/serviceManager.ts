import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildRemoteDaemonPaths } from '../paths.js';
import {
  computeDirectorySha256,
  VersionedDaemonStore,
} from '../upgrade/versionedStore.js';
import {
  buildPlatformServiceSpec,
  type PlatformServiceSpec,
} from './platformService.js';

const execFileAsync = promisify(execFile);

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

const defaultRunner: ServiceCommandRunner = async (file, args) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: 15_000,
    maxBuffer: 256 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

export interface InstallServiceOptions {
  daemonRoot: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  nodeExecutable?: string;
  brandSlug?: string;
  /** Optional macOS signed bundle executable inside `<daemonRoot>/current/...`. */
  appBundleExecutable?: string;
  /** Optional release directory to stage and activate into `current` before registering service. */
  release?: {
    version: string;
    sourceDir: string;
    sha256?: string;
  };
  /** When false, writes the unit/plist/ps1 file without invoking launchctl/systemctl/powershell. */
  registerWithOs?: boolean;
  /** When false (default), never bootout/kickstart an already-installed daemon (preserves live sessions). */
  forceRestart?: boolean;
  runCommand?: ServiceCommandRunner;
  getUid?: () => number;
}

export interface InstallServiceResult {
  spec: PlatformServiceSpec;
  installedVersion: string | null;
  registered: boolean;
}

export async function installDaemonSupervisor(store: VersionedDaemonStore): Promise<void> {
  const source = path.join(store.paths.currentLink, 'daemon.mjs');
  try {
    await fs.copyFile(source, store.paths.supervisorFile, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/**
 * Installs a versioned Remote Daemon release (if provided and not yet active)
 * and registers the OS-level supervisor (macOS LaunchAgent, Linux systemd --user,
 * Windows Scheduled Task) through the stable release supervisor.
 *
 * CRITICAL SAFETY: If a daemon is already installed at `current`, this function
 * NEVER overwrites the active version directory in place; live upgrades go
 * through `POST /api/upgrade/stage` so active remote desktop sessions stay alive.
 */
export async function installPlatformService(
  options: InstallServiceOptions,
): Promise<InstallServiceResult> {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const nodeExecutable = options.nodeExecutable ?? process.execPath;
  const runCommand = options.runCommand ?? defaultRunner;
  const store = new VersionedDaemonStore(options.daemonRoot);
  await store.ensureLayout();

  const existingActiveVersion = await store.readActiveVersion();
  const alreadyInstalled = existingActiveVersion !== null;
  let installedVersion = existingActiveVersion;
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

  await installDaemonSupervisor(store);

  const spec = buildPlatformServiceSpec({
    platform,
    homeDir,
    daemonRoot: options.daemonRoot,
    nodeExecutable,
    appBundleExecutable: options.appBundleExecutable,
    brandSlug: options.brandSlug,
  });

  const hostUnitPath = toHostFsPath(spec.unitPath, platform);
  await fs.mkdir(path.dirname(hostUnitPath), { recursive: true });
  await fs.writeFile(hostUnitPath, spec.content, { encoding: 'utf8', mode: 0o644 });

  if (options.registerWithOs === false) {
    return { spec, installedVersion, registered: false };
  }

  if (platform === 'darwin') {
    const uid = options.getUid ? options.getUid() : (process.getuid?.() ?? 501);
    const domain = `gui/${uid}`;
    if (!alreadyInstalled || options.forceRestart) {
      // Bootout any previous definition cleanly only on initial install or explicit forceRestart.
      await runCommand('launchctl', ['bootout', `${domain}/${spec.serviceName}`]).catch(() => {});
      await runCommand('launchctl', ['bootstrap', domain, spec.unitPath]);
      await runCommand('launchctl', ['kickstart', '-k', `${domain}/${spec.serviceName}`]).catch(() => {});
    } else {
      // Non-disruptive: bootstrap only if not already loaded; never kill an active remote session.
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

export async function uninstallPlatformService(options: {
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
  const runCommand = options.runCommand ?? defaultRunner;
  const spec = buildPlatformServiceSpec({
    platform,
    homeDir,
    daemonRoot: options.daemonRoot,
    nodeExecutable: options.nodeExecutable ?? process.execPath,
    brandSlug: options.brandSlug,
  });

  if (platform === 'darwin') {
    const uid = options.getUid ? options.getUid() : (process.getuid?.() ?? 501);
    await runCommand('launchctl', ['bootout', `gui/${uid}/${spec.serviceName}`]).catch(() => {});
  } else if (platform === 'linux') {
    await runCommand('systemctl', ['--user', 'disable', '--now', spec.serviceName]).catch(() => {});
    await runCommand('systemctl', ['--user', 'daemon-reload']).catch(() => {});
  } else if (platform === 'win32') {
    await runCommand('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Unregister-ScheduledTask -TaskName '${spec.serviceName}' -Confirm:$false`,
    ]).catch(() => {});
  }

  await fs.rm(toHostFsPath(spec.unitPath, platform), { force: true }).catch(() => {});
  return spec;
}

/**
 * Detached process launcher fallback for dev/CI/portable environments where
 * OS supervisor registration is disabled. Uses an independent process group
 * (`detached: true` + `unref()`) so Cindy Desktop / cindy-host exiting for an
 * app upgrade never terminates the Remote Daemon.
 */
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
