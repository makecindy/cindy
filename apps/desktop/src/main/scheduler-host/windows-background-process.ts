import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:net';
import { PassThrough } from 'node:stream';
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

export function quoteWindowsArgument(value: string): string {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

export function hasWindowsJobAddon(addon?: string): boolean {
  return existsSync(addon ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
}

export function spawnWindowsBackgroundProcess(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logFd: number,
  addon?: string,
) {
  return startJob({ application: file, commandLine: [file, ...args].map(quoteWindowsArgument).join(' '), cwd,
    env: environment(env), stdoutFd: logFd, stderrFd: logFd }, addon);
}

function environment(env: NodeJS.ProcessEnv): string[] {
  const entries = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (systemRoot !== undefined && !entries.some(([key]) => key.toLowerCase() === 'systemroot')) entries.push(['SystemRoot', systemRoot]);
  return entries.map(([key, value]) => `${key}=${value}`);
}

export function spawnWindowsJobProcess(options: {
  file: string; args?: string[]; shellCommand?: string; cwd?: string; env: NodeJS.ProcessEnv; addon?: string;
}) {
  const events = new EventEmitter();
  const streams = [new PassThrough(), new PassThrough(), new PassThrough()];
  const servers: Server[] = [];
  try {
    const paths = streams.map((stream, index) => {
      const path = `\\\\.\\pipe\\cindy-job-${randomUUID()}`;
      const server = createServer(socket => {
        server.close();
        if (stream.destroyed) { socket.destroy(); return; }
        socket.on('error', error => {
          stream.destroy();
          if (events.listenerCount('error')) events.emit('error', error);
        });
        socket.once('close', () => { if (index === 0) stream.destroy(); else stream.end(); });
        stream.once('close', () => socket.destroy());
        if (index === 0) stream.pipe(socket); else socket.pipe(stream);
      });
      server.on('error', error => { if (events.listenerCount('error')) events.emit('error', error); });
      stream.once('close', () => server.close());
      servers.push(server);
      server.listen(path);
      if (!server.listening) throw new Error('Job pipe failed to listen');
      return path;
    });
    const commandLine = options.shellCommand === undefined
      ? [options.file, ...(options.args ?? [])].map(quoteWindowsArgument).join(' ')
      : `${quoteWindowsArgument(options.file)} /d /s /c "${options.shellCommand}"`;
    return startJob({ application: options.file, commandLine, cwd: options.cwd, env: environment(options.env),
      stdinPath: paths[0], stdoutPath: paths[1], stderrPath: paths[2] }, options.addon, events, streams);
  } catch (error) {
    servers.forEach(server => server.close());
    streams.forEach(stream => stream.destroy());
    throw error;
  }
}

function startJob(options: Record<string, unknown>, addon?: string, events = new EventEmitter(), streams?: PassThrough[]) {
  const requireNative = createRequire(resolve('package.json'));
  const { ProcessJob } = requireNative(addon ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node')) as {
    ProcessJob: new (options: Record<string, unknown>) => ProcessJob;
  };
  const job = new ProcessJob(options);
  const child: ObservedProcess = Object.assign(events, { pid: job.pid, stdin: streams?.[0] ?? null, stdout: streams?.[1] ?? null, stderr: streams?.[2] ?? null });
  let exit: number | null = null;
  let released = false;
  const waiters = new Set<(confirmed: boolean) => void>();
  let pollTimer: NodeJS.Timeout;
  let outputClosed = streams ? 0 : 2;
  let closeEmitted = false;
  function emitClose() {
    if (!closeEmitted && exit !== null && outputClosed === 2 && (streams || released)) {
      closeEmitted = true;
      events.emit('close', exit, null);
    }
  }
  for (const output of streams?.slice(1) ?? []) {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; outputClosed++; emitClose(); } };
    output.once('end', finish);
    output.once('close', finish);
  }

  function scopeEmpty(): boolean {
    if (released) return true;
    if (exit === null || job.activeProcesses() !== 0 || !job.release()) return false;
    released = true;
    clearTimeout(pollTimer);
    streams?.[0].destroy();
    emitClose();
    for (const waiter of waiters) waiter(true);
    waiters.clear();
    return true;
  }

  function poll() {
    try {
      if (exit === null) {
        exit = job.exitCode();
        if (exit !== null) { events.emit('exit', exit, null); emitClose(); }
      }
      if (scopeEmpty()) return;
    } catch (error) {
      if (events.listenerCount('error')) events.emit('error', error);
    }
    pollTimer = setTimeout(poll, exit === null || waiters.size ? 50 : 500);
    if (!streams || exit !== null) pollTimer.unref();
  }
  pollTimer = setTimeout(poll, 0);
  if (!streams) pollTimer.unref();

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
