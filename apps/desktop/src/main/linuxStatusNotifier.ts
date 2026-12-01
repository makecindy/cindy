import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const STATUS_NOTIFIER_BUS_NAME = 'org.kde.StatusNotifierWatcher';
const STATUS_NOTIFIER_OBJECT_PATH = '/StatusNotifierWatcher';
const STATUS_NOTIFIER_HOST_REGISTERED_PROP = 'IsStatusNotifierHostRegistered';

const PROBE_TIMEOUT_MS = 1_500;
const PROBE_MAX_BUFFER = 4_096;
const CACHE_TTL_MS = 30_000;

// Fixed system absolute paths only; never resolve via PATH.
const GDBUS_PATH = '/usr/bin/gdbus';
const BUSCTL_PATH = '/usr/bin/busctl';
const DBUS_SEND_PATH = '/usr/bin/dbus-send';

export type DbusProbeRunner = (executable: string, args: string[]) => Promise<string>;

export interface StatusNotifierProbeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: DbusProbeRunner;
  forceRefresh?: boolean;
  now?: () => number;
}

let cachedAvailable = false;
let cachedAt = 0;
let inFlight: Promise<boolean> | null = null;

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

async function probeWithGdbus(run: DbusProbeRunner): Promise<boolean | 'missing'> {
  let ownedOut: string;
  try {
    ownedOut = await run(GDBUS_PATH, [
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
    const hostOut = await run(GDBUS_PATH, [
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

async function probeWithBusctl(run: DbusProbeRunner): Promise<boolean | 'missing'> {
  let ownedOut: string;
  try {
    ownedOut = await run(BUSCTL_PATH, [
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
    const hostOut = await run(BUSCTL_PATH, [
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

async function probeWithDbusSend(run: DbusProbeRunner): Promise<boolean> {
  let ownedOut: string;
  try {
    ownedOut = await run(DBUS_SEND_PATH, [
      '--session',
      '--print-reply=literal',
      '--dest=org.freedesktop.DBus',
      '/org/freedesktop/DBus',
      'org.freedesktop.DBus.NameHasOwner',
      `string:${STATUS_NOTIFIER_BUS_NAME}`,
    ]);
  } catch {
    return false;
  }
  if (!/\bboolean\s+true\b/.test(ownedOut)) return false;
  try {
    const hostOut = await run(DBUS_SEND_PATH, [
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
 * `org.kde.StatusNotifierWatcher` tray host.
 *
 * Uses only fixed system binary paths and never performs synchronous I/O.
 */
export async function probeLinuxStatusNotifierWatcher(
  options: StatusNotifierProbeOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  if (platform !== 'linux') {
    cachedAvailable = false;
    cachedAt = now();
    return false;
  }

  const useCache = !options.forceRefresh && !options.run;
  if (useCache && cachedAt > 0 && now() - cachedAt < CACHE_TTL_MS) {
    return cachedAvailable;
  }
  if (useCache && inFlight) {
    return inFlight;
  }

  const run = options.run ?? defaultRunner(options.env ?? process.env);
  const execute = (async () => {
    const gdbusResult = await probeWithGdbus(run);
    if (gdbusResult !== 'missing') return gdbusResult;
    const busctlResult = await probeWithBusctl(run);
    if (busctlResult !== 'missing') return busctlResult;
    return probeWithDbusSend(run);
  })().then((available) => {
    cachedAvailable = available;
    cachedAt = now();
    return available;
  });

  if (!useCache) return execute;

  inFlight = execute.finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Synchronous view of the latest async `org.kde.StatusNotifierWatcher` probe. */
export function isLinuxStatusNotifierAvailable(): boolean {
  return cachedAvailable;
}

/** @internal Unit-test helper to clear cached probe state. */
export function resetLinuxStatusNotifierCacheForTest(): void {
  cachedAvailable = false;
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
