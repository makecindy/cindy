import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export function resolveBundledNativePath(fileName: string): string | null {
  const modulePath = fileURLToPath(import.meta.url);
  if (path.basename(modulePath) !== 'daemon.mjs') return null;
  return path.join(path.dirname(modulePath), 'native', fileName);
}

export interface ResolveRemoteDaemonRootOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  localAppData?: string;
  xdgDataHome?: string;
  brandDirName?: string;
  overrideRoot?: string;
}

export interface RemoteDaemonPaths {
  root: string;
  versionsDir: string;
  currentLink: string;
  previousLink: string;
  currentPointerFile: string;
  previousPointerFile: string;
  stateDir: string;
  supervisorFile: string;
  endpointFile: string;
  tokenFile: string;
  upgradeStateFile: string;
  logsDir: string;
}

const VALID_VERSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function isSafeVersionString(version: string): boolean {
  return (
    VALID_VERSION_SEGMENT.test(version) &&
    !version.includes('..') &&
    !version.endsWith('.') &&
    !WINDOWS_RESERVED_BASENAME.test(version)
  );
}

/**
 * Resolve the independent installation root for Cindy Remote Daemon.
 * Always lives OUTSIDE Cindy.app / Cindy.exe / /opt/Cindy so upgrading the
 * main Cindy application never deletes, locks, or SIGKILLs the remote daemon.
 */
export function resolveRemoteDaemonRoot(options: ResolveRemoteDaemonRootOptions = {}): string {
  if (options.overrideRoot?.trim()) {
    return path.resolve(options.overrideRoot.trim());
  }
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const brand = options.brandDirName ?? 'CindyGlobal';

  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Application Support', brand, 'remote-daemon');
  }
  if (platform === 'win32') {
    const base = options.localAppData?.trim() || path.win32.join(homeDir, 'AppData', 'Local');
    return path.win32.join(base, brand, 'remote-daemon');
  }
  const xdg = options.xdgDataHome?.trim() || path.posix.join(homeDir, '.local', 'share');
  const linuxSlug = brand.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  return path.posix.join(xdg, linuxSlug, 'remote-daemon');
}

export function buildRemoteDaemonPaths(
  root: string,
  platform: NodeJS.Platform = process.platform,
): RemoteDaemonPaths {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const resolved = p.resolve(root);
  const stateDir = p.join(resolved, 'state');
  return {
    root: resolved,
    versionsDir: p.join(resolved, 'versions'),
    currentLink: p.join(resolved, 'current'),
    previousLink: p.join(resolved, 'previous'),
    currentPointerFile: p.join(stateDir, 'current-version.json'),
    previousPointerFile: p.join(stateDir, 'previous-version.json'),
    stateDir,
    supervisorFile: p.join(stateDir, 'supervisor.mjs'),
    endpointFile: p.join(stateDir, 'daemon-endpoint.json'),
    tokenFile: p.join(stateDir, 'daemon-api-token'),
    upgradeStateFile: p.join(stateDir, 'upgrade-state.json'),
    logsDir: p.join(resolved, 'logs'),
  };
}

export function versionDirectoryFor(paths: RemoteDaemonPaths, version: string): string {
  if (!isSafeVersionString(version)) {
    throw new Error(`INVALID_DAEMON_VERSION: ${version}`);
  }
  const candidate = path.resolve(paths.versionsDir, version);
  const relative = path.relative(paths.versionsDir, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`INVALID_DAEMON_VERSION_PATH: ${version}`);
  }
  return candidate;
}

/**
 * Safety invariant: the remote daemon installation directory must never be
 * nested inside the main Cindy application bundle/install directory; otherwise
 * replacing Cindy during an upgrade would terminate active remote sessions.
 */
export function isPathInsideDirectory(
  candidatePath: string,
  containerDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const normCandidate =
    platform === 'win32'
      ? p.resolve(candidatePath).toLowerCase()
      : p.resolve(candidatePath);
  const normContainer =
    platform === 'win32'
      ? p.resolve(containerDir).toLowerCase()
      : p.resolve(containerDir);
  if (normCandidate === normContainer) return true;
  const rel = p.relative(normContainer, normCandidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel);
}

export function assertDaemonRootOutsideAppInstall(
  daemonRoot: string,
  appInstallDir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (isPathInsideDirectory(daemonRoot, appInstallDir, platform)) {
    throw new Error(
      'REMOTE_DAEMON_ROOT_INSIDE_APP_DIR: remote daemon root must live outside the main Cindy installation directory',
    );
  }
}
