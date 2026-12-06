import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const STATUS_NOTIFIER_BUS_NAME = 'org.kde.StatusNotifierWatcher';
const STATUS_NOTIFIER_OBJECT_PATH = '/StatusNotifierWatcher';
const STATUS_NOTIFIER_HOST_REGISTERED_PROP = 'IsStatusNotifierHostRegistered';

const PROBE_TIMEOUT_MS = 1_500;
const PROBE_MAX_BUFFER = 4_096;
const CACHE_TTL_MS = 30_000;

// Fixed trusted system directories only; never resolve via PATH.
const TRUSTED_SYSTEM_BIN_DIRS = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/run/current-system/sw/bin',
  '/nix/var/nix/profiles/default/bin',
  '/run/current-system/profile/bin',
] as const;

export type LinuxStatusNotifierProbeState = 'available' | 'absent' | 'unknown';
export type DbusProbeRunner = (executable: string, args: string[]) => Promise<string>;

export interface StatusNotifierProbeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: DbusProbeRunner;
  forceRefresh?: boolean;
  now?: () => number;
}

let cachedState: LinuxStatusNotifierProbeState | null = null;
let cachedAt = 0;
let inFlight: Promise<LinuxStatusNotifierProbeState> | null = null;

function isMissingBinaryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR';
}

function defaultRunner(env: NodeJS.ProcessEnv): DbusProbeRunner {
  return async (executable: string, args: string[]) => {
    const { stdout } = await execFileAsync(executable, args, {
      env,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
    });
    return stdout;
  };
}

async function probeWithGdbus(
  executable: string,
  run: DbusProbeRunner,
): Promise<boolean | 'missing'> {
  let ownedOut: string;
  try {
    ownedOut = await run(executable, [
      'call',
      '--session',
      '--dest',
      'org.freedesktop.DBus',
      '--object-path',
      '/org/freedesktop/DBus',
      '--method',
      'org.freedesktop.DBus.NameHasOwner',
      STATUS_NOTIFIER_BUS_NAME,
    ]);
  } catch (error) {
    return isMissingBinaryError(error) ? 'missing' : false;
  }
  if (!/\(\s*true\s*,?\s*\)/.test(ownedOut)) return false;
  try {
    const hostOut = await run(executable, [
      'call',
      '--session',
      '--dest',
      STATUS_NOTIFIER_BUS_NAME,
      '--object-path',
      STATUS_NOTIFIER_OBJECT_PATH,
      '--method',
      'org.freedesktop.DBus.Properties.Get',
      STATUS_NOTIFIER_BUS_NAME,
      STATUS_NOTIFIER_HOST_REGISTERED_PROP,
    ]);
    if (/\(\s*<false>\s*,?\s*\)/.test(hostOut)) return false;
    return true;
  } catch {
    // Some minimal StatusNotifierWatcher implementations omit Properties.Get;
    // since the bus name itself is owned, treat the watcher as present.
    return true;
  }
}

async function probeWithBusctl(
  executable: string,
  run: DbusProbeRunner,
): Promise<boolean | 'missing'> {
  let ownedOut: string;
  try {
    ownedOut = await run(executable, [
      '--user',
      'call',
      'org.freedesktop.DBus',
      '/org/freedesktop/DBus',
      'org.freedesktop.DBus',
      'NameHasOwner',
      's',
      STATUS_NOTIFIER_BUS_NAME,
    ]);
  } catch (error) {
    return isMissingBinaryError(error) ? 'missing' : false;
  }
  if (!/\bb\s+true\b/.test(ownedOut)) return false;
  try {
    const hostOut = await run(executable, [
      '--user',
      'get-property',
      STATUS_NOTIFIER_BUS_NAME,
      STATUS_NOTIFIER_OBJECT_PATH,
      STATUS_NOTIFIER_BUS_NAME,
      STATUS_NOTIFIER_HOST_REGISTERED_PROP,
    ]);
    if (/\bb\s+false\b/.test(hostOut)) return false;
    return true;
  } catch {
    return true;
  }
}

async function probeWithDbusSend(
  executable: string,
  run: DbusProbeRunner,
): Promise<boolean | 'missing'> {
  let ownedOut: string;
  try {
    ownedOut = await run(executable, [
      '--session',
      '--print-reply=literal',
      '--dest=org.freedesktop.DBus',
      '/org/freedesktop/DBus',
      'org.freedesktop.DBus.NameHasOwner',
      `string:${STATUS_NOTIFIER_BUS_NAME}`,
    ]);
  } catch (error) {
    return isMissingBinaryError(error) ? 'missing' : false;
  }
  if (!/\bboolean\s+true\b/.test(ownedOut)) return false;
  try {
    const hostOut = await run(executable, [
      '--session',
      '--print-reply=literal',
      `--dest=${STATUS_NOTIFIER_BUS_NAME}`,
      STATUS_NOTIFIER_OBJECT_PATH,
      'org.freedesktop.DBus.Properties.Get',
      `string:${STATUS_NOTIFIER_BUS_NAME}`,
      `string:${STATUS_NOTIFIER_HOST_REGISTERED_PROP}`,
    ]);
    if (/\bboolean\s+false\b/.test(hostOut)) return false;
    return true;
  } catch {
    // Some minimal StatusNotifierWatcher implementations omit Properties.Get;
    // since the bus name itself is owned, treat the watcher as present.
    return true;
  }
}

/**
 * Asynchronously probe whether the Linux session D-Bus has an active
 * `org.kde.StatusNotifierWatcher` tray host, distinguishing confirmed absence
 * (`absent`) from an environment where no fixed-path D-Bus CLI probe binary
 * is installed (`unknown`).
 *
 * Uses only fixed trusted system binary paths and never performs synchronous I/O.
 */
export async function probeLinuxStatusNotifierState(
  options: StatusNotifierProbeOptions = {},
): Promise<LinuxStatusNotifierProbeState> {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  if (platform !== 'linux') {
    cachedState = 'absent';
    cachedAt = now();
    return 'absent';
  }

  const useCache = !options.forceRefresh && !options.run;
  if (useCache && cachedState !== null && cachedAt > 0 && now() - cachedAt < CACHE_TTL_MS) {
    return cachedState;
  }
  if (useCache && inFlight) {
    return inFlight;
  }

  const run = options.run ?? defaultRunner(options.env ?? process.env);
  const execute = (async (): Promise<LinuxStatusNotifierProbeState> => {
    for (const dir of TRUSTED_SYSTEM_BIN_DIRS) {
      const gdbusResult = await probeWithGdbus(`${dir}/gdbus`, run);
      if (gdbusResult !== 'missing') return gdbusResult ? 'available' : 'absent';
      const busctlResult = await probeWithBusctl(`${dir}/busctl`, run);
      if (busctlResult !== 'missing') return busctlResult ? 'available' : 'absent';
      const dbusSendResult = await probeWithDbusSend(`${dir}/dbus-send`, run);
      if (dbusSendResult !== 'missing') return dbusSendResult ? 'available' : 'absent';
    }
    return 'unknown';
  })().then((state) => {
    cachedState = state;
    cachedAt = now();
    return state;
  });

  if (!useCache) return execute;

  inFlight = execute.finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * Asynchronously probe whether the Linux session D-Bus has a confirmed active
 * `org.kde.StatusNotifierWatcher` tray host.
 */
export async function probeLinuxStatusNotifierWatcher(
  options: StatusNotifierProbeOptions = {},
): Promise<boolean> {
  return (await probeLinuxStatusNotifierState(options)) === 'available';
}

/** Synchronous view of the latest async `org.kde.StatusNotifierWatcher` probe state. */
export function getLinuxStatusNotifierState(): LinuxStatusNotifierProbeState | null {
  return cachedState;
}

/** Synchronous view of whether a `StatusNotifierWatcher` host was confirmed active. */
export function isLinuxStatusNotifierAvailable(): boolean {
  return cachedState === 'available';
}

/**
 * Synchronous gate for creating the Linux tray icon on Wayland: allowed when a
 * StatusNotifierWatcher host is confirmed active OR when probe tools are absent
 * (`unknown`), so missing CLI utilities never suppress a working Electron tray.
 */
export function isLinuxStatusNotifierTrayAllowed(): boolean {
  return cachedState === 'available' || cachedState === 'unknown';
}

/** @internal Unit-test helper to clear cached probe state. */
export function resetLinuxStatusNotifierCacheForTest(): void {
  cachedState = null;
  cachedAt = 0;
  inFlight = null;
}

/**
 * X11 sessions can show Electron's XEmbed tray even without a StatusNotifierWatcher
 * (e.g. classic tray applets), so the tray keeps its previous behaviour there.
 * Wayland has no XEmbed fallback and needs a watcher host.
 */
export function linuxSessionHasXEmbedTrayFallback(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'linux' || !env.DISPLAY?.trim()) return false;
  if (env.WAYLAND_DISPLAY?.trim()) return false;
  return (env.XDG_SESSION_TYPE ?? '').trim().toLowerCase() !== 'wayland';
}
