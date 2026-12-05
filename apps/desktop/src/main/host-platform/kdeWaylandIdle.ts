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

/** The Wayland seat owns input activity even when Electron or the target uses X11. */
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
      try { currentMonitor()?.start(); } catch { /* The guard retries at its next sample. */ }
    },
    sample() {
      if (!isKdeWaylandSession()) return electronIdle();
      try {
        // A locked seat can be idle. Require a positive answer from Plasma's
        // locker, then drain the compositor queue before returning an idle time.
        if (screenLocked()) return unknown();
        const active = execFileSync('/usr/bin/gdbus', [
          'call', '--session', '--dest', 'org.kde.screensaver', '--object-path', '/ScreenSaver',
          '--method', 'org.freedesktop.ScreenSaver.GetActive',
        ], { encoding: 'utf8', timeout: 250, killSignal: 'SIGKILL', maxBuffer: 1024, stdio: ['ignore', 'pipe', 'ignore'] });
        if (active.trim() !== '(false,)') return unknown();
        return currentMonitor()?.sample() ?? NaN;
      } catch {
        return unknown();
      }
    },
  };
}
