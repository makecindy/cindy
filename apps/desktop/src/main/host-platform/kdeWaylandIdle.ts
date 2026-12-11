import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { linuxDesktopIdentity } from '../linuxPasswordStore.js';
import { isWaylandDesktop } from '../remote-desktop/waylandCapture.js';

interface IdleMonitor {
  start(): void;
  sample(): number;
  close(): void;
}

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

function plasmaUnlocked(): boolean {
  for (const executable of ['/usr/bin/gdbus', '/run/current-system/sw/bin/gdbus', '/nix/var/nix/profiles/default/bin/gdbus']) {
    try {
      const active = execFileSync(executable, [
        'call', '--session', '--dest', 'org.kde.screensaver', '--object-path', '/ScreenSaver',
        '--method', 'org.freedesktop.ScreenSaver.GetActive',
      ], { encoding: 'utf8', timeout: 250, killSignal: 'SIGKILL', maxBuffer: 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      return active.trim() === '(false,)';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return false;
}

export function createComputerIdleReader(
  electronIdle: () => number,
  screenLocked: () => boolean,
  workerFile: () => string,
) {
  let monitor: IdleMonitor | undefined;
  let monitoredSocket: string | undefined;
  function unknown() {
    monitor?.close();
    monitor = undefined;
    return NaN;
  }
  function currentMonitor() {
    const socket = compositorSocket();
    if (socket !== monitoredSocket) {
      monitor?.close();
      monitor = undefined;
      monitoredSocket = socket;
    }
    if (!socket || monitor) return monitor;
    const module = load(workerFile()) as { createMonitor(socket: string): IdleMonitor };
    monitor = module.createMonitor(socket);
    return monitor;
  }
  return {
    start() {
      if (!isKdeWaylandSession()) return;
      try { currentMonitor()?.start(); } catch { }
    },
    sample() {
      if (!isKdeWaylandSession()) return electronIdle();
      try {
        if (screenLocked()) return unknown();
        if (!plasmaUnlocked()) return unknown();
        return currentMonitor()?.sample() ?? NaN;
      } catch {
        return unknown();
      }
    },
  };
}
