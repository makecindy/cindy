import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LoginItemState } from '../shared/loginItem.js';
import { linuxUserDesktopName, recognizeLinuxUserInstallation } from './linuxInstallation.js';
import { requireBoolean, throwIpcError } from './utils/ipcValidate.js';

/** The installed entry Cindy registers under the XDG autostart directory. */
export interface LinuxLauncher {
  /** Same basename as the application's menu entry, as the XDG spec expects. */
  desktopName: string;
  /** Stable path that survives updates, never a versioned release binary. */
  exec: string;
  name: string;
  wmClass?: string;
}

type FileSystem = Pick<
  typeof fs,
  'realpathSync' | 'accessSync' | 'readFileSync' | 'writeFileSync' | 'renameSync' | 'rmSync' | 'mkdirSync' | 'lstatSync'
>;

export interface LinuxLoginItemDependencies {
  execPath: string;
  isPackaged: boolean;
  home?: string;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  fs?: FileSystem;
  /** Cloud instances start Cindy from their own supervisor. */
  managedCloudInstance?: () => boolean;
}

/** Marks entries Cindy wrote, so it never edits or deletes someone else's file. */
const MARKER = 'X-Cindy-Login-Item=true';
/** Desktop Entry Exec quoting has two escaping layers; accept only plain paths. */
const SAFE_EXEC = /^\/[A-Za-z0-9._/+@ -]+$/;

/**
 * Stable launchers only: the Debian package's /usr/bin symlink, or the
 * `launch` script of Cindy's marked user-directory installation. Anything
 * else (AppImage, an unpacked build, a moved binary) cannot be relaunched
 * reliably after an update and is reported as unavailable.
 */
export function resolveLinuxLauncher(
  execPath: string,
  home: string,
  uid: number,
  fsApi: FileSystem = fs,
): LinuxLauncher | null {
  let exe: string;
  try {
    exe = fsApi.realpathSync(execPath);
  } catch {
    return null;
  }
  const user = recognizeLinuxUserInstallation(execPath, home, uid);
  if (user) {
    const launch = path.join(user.prefix, 'launch');
    try {
      fsApi.accessSync(launch, fs.constants.X_OK);
    } catch {
      return null;
    }
    const desktopName = linuxUserDesktopName(user.prefix);
    return SAFE_EXEC.test(launch)
      ? { desktopName, exec: launch, name: 'Cindy (User)', wmClass: desktopName.replace(/\.desktop$/, '') }
      : null;
  }
  // electron-forge's deb maker installs /usr/lib/<package>/<Exe> and links
  // /usr/bin/<package> to it; <package>.desktop is the menu entry.
  const directory = path.dirname(exe);
  if (path.dirname(directory) !== '/usr/lib') return null;
  const packageName = path.basename(directory);
  if (!/^[a-z0-9][a-z0-9.+-]*$/.test(packageName)) return null;
  const bin = `/usr/bin/${packageName}`;
  try {
    if (fsApi.realpathSync(bin) !== exe) return null;
  } catch {
    return null;
  }
  return { desktopName: `${packageName}.desktop`, exec: bin, name: path.basename(exe) };
}

function autostartDirectory(env: NodeJS.ProcessEnv, home: string): string | null {
  const configured = env.XDG_CONFIG_HOME;
  // The XDG spec ignores relative values.
  const base = configured && path.isAbsolute(configured) ? configured : path.join(home, '.config');
  return /[\n\r]/.test(base) ? null : path.join(base, 'autostart');
}

/**
 * Unquoted unless the path contains whitespace: some Exec parsers (xdg-utils'
 * first-word lookup, #11804) keep the quotes as part of the program name.
 */
function execField(exec: string): string {
  return /\s/.test(exec) ? `"${exec}"` : exec;
}

export function linuxAutostartEntry(launcher: LinuxLauncher): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${launcher.name}`,
    `Exec=${execField(launcher.exec)}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ...(launcher.wmClass ? [`StartupWMClass=${launcher.wmClass}`] : []),
    MARKER,
    '',
  ].join('\n');
}

/** Keys of the main group only; later groups (actions) never decide startup. */
function mainGroup(content: string): Map<string, string> {
  const values = new Map<string, string>();
  let inMain = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inMain = line === '[Desktop Entry]';
      continue;
    }
    const separator = line.indexOf('=');
    if (!inMain || separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!values.has(key)) values.set(key, line.slice(separator + 1).trim());
  }
  return values;
}

/**
 * Same contract as Windows and macOS: the desktop owns the preference, so
 * reads never write, a missing entry means off, and turning it off in the
 * desktop's own startup tool (Hidden / X-GNOME-Autostart-enabled) is honored.
 */
export function createLinuxLoginItemSettings(deps: LinuxLoginItemDependencies) {
  const fsApi = deps.fs ?? fs;
  const home = deps.home ?? os.homedir();
  const uid = deps.uid ?? process.getuid?.() ?? -1;
  const env = deps.env ?? process.env;

  function target(): { file: string; launcher: LinuxLauncher } | null {
    if (deps.managedCloudInstance?.()) return null;
    const launcher = resolveLinuxLauncher(deps.execPath, home, uid, fsApi);
    const directory = autostartDirectory(env, home);
    if (!launcher || !directory) return null;
    return { file: path.join(directory, launcher.desktopName), launcher };
  }

  function readOwnEntry(file: string): Map<string, string> | null {
    try {
      const stat = fsApi.lstatSync(file);
      if (!stat.isFile() || (uid >= 0 && stat.uid !== uid)) return null;
      const content = fsApi.readFileSync(file, 'utf8');
      return content.split(/\r?\n/).some((line) => line.trim() === MARKER) ? mainGroup(content) : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  }

  function read(): LoginItemState {
    if (!deps.isPackaged) {
      return { available: false, unavailableReason: 'development', enabled: false, requiresApproval: false };
    }
    const resolved = target();
    if (!resolved) {
      return { available: false, unavailableReason: 'installation', enabled: false, requiresApproval: false };
    }
    let entry: Map<string, string> | null;
    try {
      entry = readOwnEntry(resolved.file);
    } catch {
      throwIpcError('INTERNAL', 'Unable to read login startup settings');
    }
    const enabled = Boolean(
      entry &&
        entry.get('Exec') === execField(resolved.launcher.exec) &&
        entry.get('Hidden')?.toLowerCase() !== 'true' &&
        entry.get('X-GNOME-Autostart-enabled')?.toLowerCase() !== 'false',
    );
    return { available: true, enabled, requiresApproval: false };
  }

  function set(rawEnabled: unknown): LoginItemState {
    const enabled = requireBoolean(rawEnabled, 'enabled');
    const resolved = read().available ? target() : null;
    if (!resolved) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Login startup requires an installed Linux package');
    }
    const { file, launcher } = resolved;
    try {
      const existing = (() => {
        try {
          return fsApi.lstatSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
          throw error;
        }
      })();
      // Never replace or remove a file Cindy did not write (a user's own entry,
      // or a symlink placed there): report it instead of overwriting it.
      if (existing && !readOwnEntry(file)) {
        throwIpcError('PRECONDITION_FAILED', 'Another startup entry already uses this name');
      }
      if (enabled) {
        fsApi.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const temp = `${file}.${process.pid}.tmp`;
        try {
          fsApi.writeFileSync(temp, linuxAutostartEntry(launcher), { mode: 0o644, flag: 'wx' });
          fsApi.renameSync(temp, file);
        } finally {
          fsApi.rmSync(temp, { force: true });
        }
      } else if (existing) {
        fsApi.rmSync(file, { force: true });
      }
    } catch (error) {
      if (error instanceof Error && /^\[[A-Z_]+\]/.test(error.message)) throw error;
      throwIpcError('INTERNAL', 'Unable to update login startup settings');
    }
    const state = read();
    if (state.enabled !== enabled) {
      throwIpcError('PRECONDITION_FAILED', 'The system did not apply the login startup setting');
    }
    return state;
  }

  return { read, set };
}
