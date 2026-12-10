import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { ObservedProcess } from '../utils/process-observation.js';

interface ProcessJob {
  readonly pid: number;
  exitCode(): number | null;
  activeProcesses(): number;
  terminate(code: number): void;
  release(): boolean;
}

// CreateProcessW uses the Windows command-line quoting convention, not shell quoting.
export function quoteWindowsArgument(value: string): string {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

export function spawnWindowsBackgroundProcess(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logFd: number,
  addon?: string,
) {
  const requireNative = createRequire(resolve('package.json'));
  const { ProcessJob } = requireNative(addon ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node')) as {
    ProcessJob: new (options: Record<string, unknown>) => ProcessJob;
  };
  const job = new ProcessJob({
    application: file,
    commandLine: [file, ...args].map(quoteWindowsArgument).join(' '),
    cwd,
    env: Object.entries(env).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`),
    stdoutFd: logFd,
    stderrFd: logFd,
  });
  const events = new EventEmitter();
  const child: ObservedProcess = Object.assign(events, { pid: job.pid, stdin: null, stdout: null, stderr: null });
  let exit: number | null = null;
  let released = false;
  const waiters = new Set<(confirmed: boolean) => void>();
  let pollTimer: NodeJS.Timeout;

  function scopeEmpty(): boolean {
    if (released) return true;
    if (exit === null || job.activeProcesses() !== 0 || !job.release()) return false;
    released = true;
    clearTimeout(pollTimer);
    events.emit('close', exit, null);
    for (const waiter of waiters) waiter(true);
    waiters.clear();
    return true;
  }

  function poll() {
    try {
      if (exit === null) {
        exit = job.exitCode();
        if (exit !== null) events.emit('exit', exit, null);
      }
      if (scopeEmpty()) return;
    } catch (error) {
      if (events.listenerCount('error')) events.emit('error', error);
    }
    pollTimer = setTimeout(poll, exit === null || waiters.size ? 50 : 500);
    pollTimer.unref();
  }
  pollTimer = setTimeout(poll, 0);
  pollTimer.unref();

  return {
    child,
    scopeEmpty,
    terminate(settled: (confirmed: boolean) => void) {
      try {
        if (scopeEmpty()) { settled(true); return; }
        job.terminate(1);
        const finish = (confirmed: boolean) => {
          clearTimeout(deadline);
          waiters.delete(finish);
          settled(confirmed);
        };
        const deadline = setTimeout(() => finish(false), 4_900);
        deadline.unref();
        waiters.add(finish);
      } catch { settled(false); }
    },
  };
}
