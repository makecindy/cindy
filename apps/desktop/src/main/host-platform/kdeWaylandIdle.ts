import { execFile, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { linuxDesktopIdentity } from '../linuxPasswordStore.js';
import { isWaylandDesktop } from '../remote-desktop/waylandCapture.js';

interface IdleMonitor {
  start(): void;
  sample(): number;
  close(): void;
}

export interface ComputerIdleReaderOptions {
  plasmaCacheTtlMs?: number;
  now?: () => number;
}

const GDBUS_EXECUTABLES = [
  '/usr/bin/gdbus',
  '/run/current-system/sw/bin/gdbus',
  '/nix/var/nix/profiles/default/bin/gdbus',
] as const;

const GDBUS_SCREEN_SAVER_ARGS = [
  'call', '--session', '--dest', 'org.kde.screensaver', '--object-path', '/ScreenSaver',
  '--method', 'org.freedesktop.ScreenSaver.GetActive',
];

const GDBUS_TIMEOUT_MS = 250;
const GDBUS_MAX_BUFFER = 1024;
const DEFAULT_PLASMA_CACHE_TTL_MS = 1_000;

const load = createRequire(__filename);

export function isKdeWaylandSession() {
  return (isWaylandDesktop(process.platform, process.env) || (process.platform === 'linux' && !!process.env.WAYLAND_SOCKET))
    && linuxDesktopIdentity(process.env).split(':').some(part => /^(kde|plasma)$/i.test(part.trim()));
}

function compositorSocket(): string | undefined {
  const display = process.env.WAYLAND_DISPLAY;
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!display || process.env.WAYLAND_SOCKET) return undefined;
  if (path.isAbsolute(display)) return display;
  if (!runtime || !path.isAbsolute(runtime) || path.basename(display) !== display) return undefined;
  return path.join(runtime, display);
}

export function createComputerIdleReader(
  electronIdle: () => number,
  screenLocked: () => boolean,
  workerFile: () => string,
  options: ComputerIdleReaderOptions = {},
) {
  const plasmaCacheTtlMs = options.plasmaCacheTtlMs ?? DEFAULT_PLASMA_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());

  let monitor: IdleMonitor | undefined;
  let monitoredSocket: string | undefined;
  let plasmaCache: { unlocked: boolean; updatedAt: number } | undefined;
  let inFlightProbe: Promise<boolean> | undefined;
  let cancelActiveProbe: (() => void) | undefined;
  let activeChild: ChildProcess | undefined;
  let probeEpoch = 0;

  function killActiveChild() {
    const child = activeChild;
    activeChild = undefined;
    if (!child) return;
    try { child.kill?.('SIGKILL'); } catch { return; }
  }

  function cancelInFlight() {
    probeEpoch += 1;
    killActiveChild();
    const cancel = cancelActiveProbe;
    cancelActiveProbe = undefined;
    inFlightProbe = undefined;
    cancel?.();
  }

  function closeMonitor() {
    monitor?.close();
    monitor = undefined;
  }

  function unknown() {
    cancelInFlight();
    plasmaCache = undefined;
    closeMonitor();
    return NaN;
  }

  function syncMonitoredSocket(): string | undefined {
    const socket = compositorSocket();
    if (socket !== monitoredSocket) {
      cancelInFlight();
      plasmaCache = undefined;
      closeMonitor();
      monitoredSocket = socket;
    }
    return socket;
  }

  function currentMonitor() {
    const socket = syncMonitoredSocket();
    if (!socket || monitor) return monitor;
    const module = load(workerFile()) as { createMonitor(socket: string): IdleMonitor };
    monitor = module.createMonitor(socket);
    return monitor;
  }

  function hasFreshUnlockedCache(): boolean {
    return plasmaCache !== undefined
      && plasmaCache.unlocked
      && now() - plasmaCache.updatedAt < plasmaCacheTtlMs;
  }

  function hasFreshCache(): boolean {
    return plasmaCache !== undefined
      && now() - plasmaCache.updatedAt < plasmaCacheTtlMs;
  }

  function probePlasmaUnlocked(): Promise<boolean> {
    if (inFlightProbe) return inFlightProbe;
    const epoch = probeEpoch;
    let settled = false;
    const promise = new Promise<boolean>((resolve) => {
      const finish = (unlocked: boolean) => {
        if (settled) return;
        settled = true;
        if (cancelActiveProbe === cancel) cancelActiveProbe = undefined;
        if (inFlightProbe === promise) inFlightProbe = undefined;
        if (epoch !== probeEpoch) {
          resolve(false);
          return;
        }
        let locked = true;
        try {
          locked = !isKdeWaylandSession() || screenLocked();
        } catch {
          locked = true;
        }
        if (locked) {
          plasmaCache = undefined;
          closeMonitor();
          resolve(false);
          return;
        }
        plasmaCache = { unlocked, updatedAt: now() };
        if (!unlocked) closeMonitor();
        resolve(unlocked);
      };
      const cancel = () => {
        if (settled) return;
        settled = true;
        resolve(false);
      };
      cancelActiveProbe = cancel;

      const tryExecutable = (index: number) => {
        if (settled || epoch !== probeEpoch) {
          finish(false);
          return;
        }
        if (index >= GDBUS_EXECUTABLES.length) {
          finish(false);
          return;
        }
        const executable = GDBUS_EXECUTABLES[index];
        try {
          let childRef: ChildProcess | undefined;
          childRef = execFile(
            executable,
            GDBUS_SCREEN_SAVER_ARGS,
            {
              encoding: 'utf8',
              timeout: GDBUS_TIMEOUT_MS,
              killSignal: 'SIGKILL',
              maxBuffer: GDBUS_MAX_BUFFER,
            },
            (error, stdout) => {
              if (childRef && activeChild === childRef) activeChild = undefined;
              childRef = undefined;
              if (settled || epoch !== probeEpoch) return;
              if (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                  tryExecutable(index + 1);
                  return;
                }
                finish(false);
                return;
              }
              finish(typeof stdout === 'string' && stdout.trim() === '(false,)');
            },
          );
          if (epoch !== probeEpoch) {
            try { childRef?.kill?.('SIGKILL'); } catch { return; }
            return;
          }
          if (!settled) activeChild = childRef;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            tryExecutable(index + 1);
            return;
          }
          finish(false);
        }
      };

      tryExecutable(0);
    });
    if (!settled) inFlightProbe = promise;
    return promise;
  }

  function refresh(): Promise<boolean> {
    if (!isKdeWaylandSession()) return Promise.resolve(true);
    try {
      if (screenLocked()) {
        unknown();
        return Promise.resolve(false);
      }
      syncMonitoredSocket();
      return probePlasmaUnlocked();
    } catch {
      unknown();
      return Promise.resolve(false);
    }
  }

  function ensureFresh(): Promise<boolean> | undefined {
    if (!isKdeWaylandSession()) return undefined;
    try {
      if (screenLocked()) {
        unknown();
        return undefined;
      }
      syncMonitoredSocket();
      if (hasFreshUnlockedCache()) return undefined;
      return probePlasmaUnlocked();
    } catch {
      unknown();
      return undefined;
    }
  }

  return {
    start() {
      if (!isKdeWaylandSession()) return;
      try { currentMonitor()?.start(); } catch { void 0; }
      void refresh();
    },
    refresh,
    ensureFresh,
    close() {
      cancelInFlight();
      plasmaCache = undefined;
      closeMonitor();
      monitoredSocket = undefined;
    },
    sample() {
      if (!isKdeWaylandSession()) return electronIdle();
      try {
        if (screenLocked()) return unknown();
        syncMonitoredSocket();
        if (hasFreshUnlockedCache()) {
          return currentMonitor()?.sample() ?? NaN;
        }
        if (!hasFreshCache()) {
          void probePlasmaUnlocked();
        }
        return NaN;
      } catch {
        return unknown();
      }
    },
  };
}
