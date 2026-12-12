import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:net';
import { constants as osConstants } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { PassThrough, type Writable } from 'node:stream';
import type { ObservedProcess } from '../utils/process-observation.js';

interface Job {
  readonly pid: number;
  exitCode(): number | null;
  activeProcesses(): number;
  terminate(code: number): void;
  release(): boolean;
}

export interface ResidentProcess {
  child: ObservedProcess;
  spawnFailureConfirmsRelease?: boolean;
  onUnconfirmedTermination?(notify: (error: Error) => void): void;
  terminate(settled: (confirmed: boolean) => void): void;
}

export type ResidentProcessFactory = (
  command: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  addon?: string,
  posixOwner?: string,
) => ResidentProcess;

export function spawnResidentProcess(command: string, cwd: string | undefined, env: NodeJS.ProcessEnv, addon?: string, posixOwner?: string, authorizeStart?: () => { allowed: boolean; deadline: number | null }): ResidentProcess {
  if (process.platform !== 'win32') {
    if (!posixOwner || !isAbsolute(posixOwner)) throw new Error('Absolute POSIX resident owner path is required');
    const monitorChild = spawn(posixOwner, [command], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'], detached: true,
    });
    const control = monitorChild.stdio[3] as Writable | null;
    const status = monitorChild.stdio[4];
    const events = new EventEmitter();
    const child = Object.assign(events, {
      pid: monitorChild.pid, stdin: monitorChild.stdin, stdout: monitorChild.stdout, stderr: monitorChild.stderr,
    });
    let scriptStatus = '';
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let statusClosed = false;
    let close: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let emitted = false;
    const emitExit = () => {
      if (!exited || !statusClosed || emitted) return;
      emitted = true;
      const parsed = parseStatus();
      const code = parsed ? parsed[0] : exited.code;
      const signal = parsed ? parsed[1] : exited.signal;
      events.emit('exit', code, signal);
      if (close) events.emit('close', code, signal);
    };
    const parseStatus = (): [number | null, NodeJS.Signals | null] | null => {
      const match = /^([ES])(\d+)\n$/.exec(scriptStatus);
      if (!match) return null;
      const number = Number(match[2]);
      if (match[1] === 'E') return number <= 255 ? [number, null] : null;
      const signal = Object.entries(osConstants.signals).find(([, value]) => value === number)?.[0];
      return signal ? [null, signal as NodeJS.Signals] : null;
    };
    control?.on('error', () => {});
    status?.on('error', () => {});
    let pendingStatus = '';
    let authorized = false;
    status?.on('data', chunk => {
      pendingStatus += String(chunk);
      if (pendingStatus.length > 128) { control?.destroy(); return; }
      for (;;) {
        const end = pendingStatus.indexOf('\n');
        if (end < 0) break;
        const line = pendingStatus.slice(0, end);
        pendingStatus = pendingStatus.slice(end + 1);
        if (line === 'R' && !authorized) {
          authorized = true;
          try {
            const admission = authorizeStart?.() ?? { allowed: true, deadline: null };
            if (!admission.allowed || (admission.deadline !== null && (!Number.isSafeInteger(admission.deadline) || admission.deadline <= Date.now()))) control?.destroy();
            else control?.write(`${admission.deadline ?? 0}\n`);
          } catch { control?.destroy(); }
        } else if (/^[ES]\d+$/.test(line) && !scriptStatus) scriptStatus = `${line}\n`;
        else control?.destroy();
      }
    });
    status?.once('close', () => { statusClosed = true; emitExit(); });
    monitorChild.on('error', error => events.emit('error', error));
    monitorChild.once('exit', (code, signal) => { exited = { code, signal }; emitExit(); });
    monitorChild.once('close', (code, signal) => {
      close = { code, signal };
      if (emitted) {
        const parsed = parseStatus();
        events.emit('close', parsed ? parsed[0] : code, parsed ? parsed[1] : signal);
      }
    });
    let empty = false;
    return {
      child,
      terminate(settled) {
        control?.destroy();
        if (empty) { settled(true); return; }
        const pid = monitorChild.pid;
        if (pid === undefined) { settled(false); return; }
        const deadline = Date.now() + 2_000;
        const poll = () => {
          try { process.kill(-pid, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') { empty = true; settled(true); return; }
            if ((error as NodeJS.ErrnoException).code !== 'EPERM') { settled(false); return; }
          }
          setTimeout(poll, Date.now() < deadline ? 100 : 1_000).unref();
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
      if (exit !== null && job.release()) {
        released = true;
        clearTimeout(timer);
        stdin.destroy();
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
