import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ObservedProcess } from '../utils/process-observation.js';

interface Job {
  readonly pid: number;
  exitCode(): number | null;
  activeProcesses(): number;
  terminate(code: number): void;
  release(): boolean;
}

interface ResidentProcess {
  child: ObservedProcess;
  terminate(settled: (confirmed: boolean) => void): void;
}

export function spawnResidentProcess(command: string, cwd: string | undefined, env: NodeJS.ProcessEnv, addon?: string): ResidentProcess {
  if (process.platform !== 'win32') {
    const child = spawn(command, { cwd, env, stdio: 'pipe', windowsHide: true, detached: true, shell: true });
    let empty = false;
    return {
      child,
      terminate(settled) {
        if (empty) { settled(true); return; }
        if (child.pid === undefined) { settled(false); return; }
        const complete = (error: unknown) => {
          empty = (error as NodeJS.ErrnoException).code === 'ESRCH';
          settled(empty);
        };
        const group = -child.pid;
        try { process.kill(group, 'SIGKILL'); } catch (error) {
          complete(error);
          return;
        }
        const deadline = Date.now() + 2_000;
        const poll = () => {
          try { process.kill(group, 0); } catch (error) {
            complete(error);
            return;
          }
          // A slow reaper may leave the group observable after SIGKILL.
          // Preserve ownership and back off instead of claiming success.
          setTimeout(poll, Date.now() < deadline ? 50 : 1_000);
        };
        poll();
      },
    };
  }
  const requireNative = createRequire(resolve('package.json'));
  const { ProcessJob } = requireNative(addon ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node')) as {
    ProcessJob: new (options: Record<string, unknown>) => Job;
  };
  const streams = [new PassThrough(), new PassThrough(), new PassThrough()];
  const [stdin, stdout, stderr] = streams;
  const servers: Server[] = [];
  const events = new EventEmitter();
  let job: Job;
  try {
    const paths = streams.map((stream, index) => {
      const path = `\\\\.\\pipe\\cindy-resident-${randomUUID()}`;
      const server = createServer(socket => {
        server.close();
        if (stream.destroyed) { socket.destroy(); return; }
        socket.on('error', () => stream.destroy());
        socket.once('close', () => {
          if (index === 0) stream.destroy();
          else stream.end();
        });
        stream.once('close', () => socket.destroy());
        if (index === 0) stdin.pipe(socket);
        else socket.pipe(stream);
      });
      server.on('error', error => {
        stream.destroy();
        if (events.listenerCount('error')) events.emit('error', error);
      });
      stream.once('close', () => server.close());
      servers.push(server);
      server.listen(path);
      // Pipe binding is synchronous; the listening event is deferred by Node.
      // Never invoke the synchronous native constructor without a bound server.
      if (!server.listening) throw new Error('Resident script pipe failed to listen');
      return path;
    });
    const application = process.env.ComSpec || resolve(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    job = new ProcessJob({ application, commandLine: `"${application}" /d /s /c "${command}"`, cwd,
      env: Object.entries(env).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`),
      stdinPath: paths[0], stdoutPath: paths[1], stderrPath: paths[2] });
  } catch (error) {
    servers.forEach(server => server.close());
    streams.forEach(stream => stream.destroy());
    throw error;
  }
  const child = Object.assign(events, { pid: job.pid, stdin, stdout, stderr });
  let exit: number | null = null;
  let released = false;
  let outputClosed = 0;
  const close = () => {
    if (++outputClosed !== 2) return;
    if (exit !== null) events.emit('close', exit, null);
    else if (!released) schedulePoll(0);
  };
  for (const output of [stdout, stderr]) {
    let ended = false;
    const finish = () => { if (!ended) { ended = true; close(); } };
    output.once('end', finish);
    output.once('close', finish);
  }
  const waiters = new Set<(confirmed: boolean) => void>();
  let timer: NodeJS.Timeout;
  let fastUntil = 0;
  function schedulePoll(delay: number): void {
    clearTimeout(timer);
    if (!released) timer = setTimeout(poll, delay);
  }
  const poll = () => {
    if (released) return;
    try {
      if (exit === null) {
        exit = job.exitCode();
        if (exit !== null) {
          events.emit('exit', exit, null);
          if (outputClosed === 2) events.emit('close', exit, null);
        }
      }
      if (exit !== null && job.activeProcesses() === 0 && job.release()) {
        released = true;
        clearTimeout(timer);
        stdin.destroy();
        // Output connections may still be queued or have buffered data.
        // ProcessOwner drains them and destroys the streams on its deadline;
        // each stream closes its listening server even if never connected.
        for (const waiter of waiters) waiter(true);
        waiters.clear();
        return;
      }
    } catch (error) {
      if (events.listenerCount('error')) events.emit('error', error);
    }
    schedulePoll(waiters.size && Date.now() < fastUntil ? 50 : 1_000);
  };
  schedulePoll(0);
  return {
    child,
    terminate(settled) {
      if (released) { settled(true); return; }
      try {
        if (job.activeProcesses() > 0) job.terminate(1);
        waiters.add(settled);
        fastUntil = Date.now() + 2_000;
        schedulePoll(0);
      } catch { settled(false); }
    },
  };
}
