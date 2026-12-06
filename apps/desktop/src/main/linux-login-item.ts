import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LoginItemState } from '../shared/loginItem.js';
import { linuxUserDesktopName, recognizeLinuxUserInstallationAsync } from './linuxInstallation.js';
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

/** Promise-based file access only: these run inside settings IPC handlers. */
export type LinuxLoginItemFileSystem = Pick<
  typeof fs.promises,
  'realpath' | 'access' | 'readFile' | 'writeFile' | 'rename' | 'rm' | 'mkdir' | 'lstat'
>;

export interface LinuxLoginItemDependencies {
  execPath: string;
  isPackaged: boolean;
  home?: string;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  fs?: LinuxLoginItemFileSystem;
  /** Cloud instances start Cindy from their own supervisor. */
  managedCloudInstance?: () => boolean;
}

/** Marks entries Cindy wrote, so it never edits or deletes someone else's file. */
const MARKER = 'X-Cindy-Login-Item=true';
/** Control characters cannot be represented in a desktop entry value. `%`
 * would need `%%`, which GLib does not unescape when it checks that the
 * program exists, so GNOME refuses the entry; register-desktop.sh rejects
 * such install prefixes for the same reason. */
function unrepresentable(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f || char === '%') return true;
  }
  return false;
}

/**
 * Stable launchers only: the Debian package's /usr/bin symlink, or the
 * `launch` script of Cindy's marked user-directory installation. Anything
 * else (AppImage, an unpacked build, a moved binary) cannot be relaunched
 * reliably after an update and is reported as unavailable.
 */
export async function resolveLinuxLauncher(
  execPath: string,
  home: string,
  uid: number,
  fsApi: LinuxLoginItemFileSystem = fs.promises,
): Promise<LinuxLauncher | null> {
  let exe: string;
  try {
    exe = await fsApi.realpath(execPath);
  } catch {
    return null;
  }
  const user = await recognizeLinuxUserInstallationAsync(execPath, home, uid);
  if (user) {
    const launch = path.join(user.prefix, 'launch');
    try {
      await fsApi.access(launch, fs.constants.X_OK);
    } catch {
      return null;
    }
    if (unrepresentable(launch)) return null;
    const desktopName = linuxUserDesktopName(user.prefix);
    return { desktopName, exec: launch, name: 'Cindy (User)', wmClass: desktopName.replace(/\.desktop$/, '') };
  }
  // electron-forge's deb maker installs /usr/lib/<package>/<Exe> and links
  // /usr/bin/<package> to it; <package>.desktop is the menu entry.
  const directory = path.dirname(exe);
  if (path.dirname(directory) !== '/usr/lib') return null;
  const packageName = path.basename(directory);
  if (!/^[a-z0-9][a-z0-9.+-]*$/.test(packageName)) return null;
  const bin = `/usr/bin/${packageName}`;
  try {
    if ((await fsApi.realpath(bin)) !== exe) return null;
  } catch {
    return null;
  }
  return { desktopName: `${packageName}.desktop`, exec: bin, name: path.basename(exe) };
}

function autostartDirectory(env: NodeJS.ProcessEnv, home: string): string | null {
  const configured = env.XDG_CONFIG_HOME;
  // The XDG spec ignores relative values.
  const base = configured && path.isAbsolute(configured) ? configured : path.join(home, '.config');
  return unrepresentable(base) ? null : path.join(base, 'autostart');
}

/** Characters the Desktop Entry spec reserves in Exec arguments. */
const RESERVED = /[\s"'\\><~|&;$*?#()`]/;

/**
 * Desktop Entry Exec encoding, both layers: reserved characters force double
 * quotes with `"` `` ` `` `$` `\` escaped, and the string value then escapes
 * every backslash. Non-ASCII paths need no escaping. Plain paths stay
 * unquoted: some Exec parsers (xdg-utils' first-word lookup, #11804) keep
 * quotes as part of the program name. Callers reject `%` (see unrepresentable).
 */
export function desktopExecValue(argument: string): string {
  const quoted = RESERVED.test(argument)
    ? `"${argument.replace(/(["`$\\])/g, '\\$1')}"`
    : argument;
  return quoted.replace(/\\/g, '\\\\');
}

export function linuxAutostartEntry(launcher: LinuxLauncher): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${launcher.name}`,
    `Exec=${desktopExecValue(launcher.exec)}`,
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

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Same contract as Windows and macOS: the desktop owns the preference, so
 * reads never write, a missing entry means off, and turning it off in the
 * desktop's own startup tool (Hidden / X-GNOME-Autostart-enabled) is honored.
 * All file access is asynchronous: these run in IPC handlers.
 */
export function createLinuxLoginItemSettings(deps: LinuxLoginItemDependencies) {
  const fsApi = deps.fs ?? fs.promises;
  const home = deps.home ?? os.homedir();
  const uid = deps.uid ?? process.getuid?.() ?? -1;
  const env = deps.env ?? process.env;

  async function target(): Promise<{ file: string; launcher: LinuxLauncher } | null> {
    if (deps.managedCloudInstance?.()) return null;
    const launcher = await resolveLinuxLauncher(deps.execPath, home, uid, fsApi);
    const directory = autostartDirectory(env, home);
    if (!launcher || !directory) return null;
    return { file: path.join(directory, launcher.desktopName), launcher };
  }

  async function readOwnEntry(file: string): Promise<Map<string, string> | null> {
    try {
      const stat = await fsApi.lstat(file);
      if (!stat.isFile() || (uid >= 0 && stat.uid !== uid)) return null;
      const content = await fsApi.readFile(file, 'utf8');
      return content.split(/\r?\n/).some((line) => line.trim() === MARKER) ? mainGroup(content) : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async function stateFor(resolved: { file: string; launcher: LinuxLauncher }): Promise<LoginItemState> {
    let entry: Map<string, string> | null;
    try {
      entry = await readOwnEntry(resolved.file);
    } catch {
      throwIpcError('INTERNAL', 'Unable to read login startup settings');
    }
    const enabled = Boolean(
      entry &&
        entry.get('Exec') === desktopExecValue(resolved.launcher.exec) &&
        entry.get('Hidden')?.toLowerCase() !== 'true' &&
        entry.get('X-GNOME-Autostart-enabled')?.toLowerCase() !== 'false',
    );
    return { available: true, enabled, requiresApproval: false };
  }

  async function read(): Promise<LoginItemState> {
    if (!deps.isPackaged) {
      return { available: false, unavailableReason: 'development', enabled: false, requiresApproval: false };
    }
    const resolved = await target();
    if (!resolved) {
      return { available: false, unavailableReason: 'installation', enabled: false, requiresApproval: false };
    }
    return stateFor(resolved);
  }

  async function set(rawEnabled: unknown): Promise<LoginItemState> {
    const enabled = requireBoolean(rawEnabled, 'enabled');
    const resolved = deps.isPackaged ? await target() : null;
    if (!resolved) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Login startup requires an installed Linux package');
    }
    const { file, launcher } = resolved;
    try {
      let existing: fs.Stats | null = null;
      try {
        existing = await fsApi.lstat(file);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      // Never replace or remove a file Cindy did not write (a user's own entry,
      // or a symlink placed there): report it instead of overwriting it.
      if (existing && !(await readOwnEntry(file))) {
        throwIpcError('PRECONDITION_FAILED', 'Another startup entry already uses this name');
      }
      if (enabled) {
        await fsApi.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const temp = `${file}.${process.pid}.tmp`;
        try {
          await fsApi.writeFile(temp, linuxAutostartEntry(launcher), { mode: 0o644, flag: 'wx' });
          await fsApi.rename(temp, file);
        } finally {
          await fsApi.rm(temp, { force: true });
        }
      } else if (existing) {
        await fsApi.rm(file, { force: true });
      }
    } catch (error) {
      if (error instanceof Error && /^\[[A-Z_]+\]/.test(error.message)) throw error;
      throwIpcError('INTERNAL', 'Unable to update login startup settings');
    }
    const state = await stateFor(resolved);
    if (state.enabled !== enabled) {
      throwIpcError('PRECONDITION_FAILED', 'The system did not apply the login startup setting');
    }
    return state;
  }

  return { read, set };
}
