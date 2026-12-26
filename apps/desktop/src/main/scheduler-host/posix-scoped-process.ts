import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { constants } from 'node:os';
import { getSystemErrorName } from 'node:util';
import type { Duplex } from 'node:stream';
import type { SchedulerProcessHandle } from './proc-util';

interface PosixScopedProcessOptions {
  file: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: readonly ['pipe' | 'ignore' | number, 'pipe' | 'ignore' | number, 'pipe' | 'ignore' | number];
  launcher: string;
}

const signals = new Map<number, NodeJS.Signals>(
  Object.entries(constants.signals).map(([name, number]) => [number, name as NodeJS.Signals]),
);

type RootStatus = [number | null, NodeJS.Signals | null];

export function spawnPosixScopedProcess(options: PosixScopedProcessOptions): SchedulerProcessHandle {
  const stdio = options.stdio ?? ['pipe', 'pipe', 'pipe'];
  if (stdio.length !== 3 || stdio.some(value => value !== 'pipe' && value !== 'ignore' && !(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0))) {
    throw new TypeError('stdio must contain three pipe, ignore, or non-negative file descriptor values');
  }
  const anchor = spawn(options.launcher, [options.file, ...options.args], {
    cwd: options.cwd, env: options.env, detached: true, stdio: [...stdio, 'pipe'],
  });
  const control = anchor.stdio[3] as Duplex;
  const child = Object.assign(new EventEmitter(), {
    pid: undefined as number | undefined, stdin: anchor.stdin, stdout: anchor.stdout, stderr: anchor.stderr,
  });
  let pgid: number | undefined;
  let state: 'initial' | 'running' | 'not-executed' | 'exited' | 'unknown' = 'initial';
  let result: RootStatus | undefined;
  let exitOnControlClose: RootStatus | undefined;
  let unidentifiedErrorReported = false;
  let buffer = '';
  let outputClosed = 0;
  let closeEmitted = false;
  let failed = false;
  let stopping = false;
  let stopCommandSent = false;
  let terminationDone: boolean | undefined;
  let anchorSpawnFailed = false;
  let preAnchorFailure = false;
  let outerExited = false;
  let controlClosed = !control;
  const waiters: Array<(confirmed: boolean) => void> = [];

  const scopeEmpty = (): boolean => {
    if (anchorSpawnFailed) return true;
    if (preAnchorFailure) return !failed && outerExited && controlClosed;
    if (!controlClosed || !pgid || (state !== 'exited' && state !== 'not-executed' && state !== 'unknown')) return false;
    try { process.kill(-pgid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  };
  const maybeClose = (): void => {
    if (!closeEmitted && result && outputClosed === 2) {
      closeEmitted = true;
      child.emit('close', ...result);
    }
  };
  for (const stream of [anchor.stdout, anchor.stderr]) {
    let closed = false;
    const finish = () => { if (!closed) { closed = true; outputClosed++; maybeClose(); } };
    if (!stream) finish();
    else { stream.once('end', finish); stream.once('close', finish); }
  }
  const reportExit = (status: RootStatus): void => {
    result = status;
    if (!unidentifiedErrorReported) child.emit('exit', ...result);
    maybeClose();
  };
  const fail = (error: Error): void => {
    if (failed) return;
    failed = true;
    if (state === 'initial' || state === 'running') state = 'unknown';
    if (!result) {
      unidentifiedErrorReported = child.pid === undefined;
      child.emit('error', error);
    }
    control?.destroy();
  };
  const finishTermination = (confirmed: boolean): void => {
    if (terminationDone !== undefined) return;
    if (confirmed) terminationDone = true;
    stopping = false;
    for (const waiter of waiters.splice(0)) waiter(confirmed);
  };
  const terminate = (settled: (confirmed: boolean) => void): void => {
    if (terminationDone !== undefined) { settled(terminationDone); return; }
    waiters.push(settled);
    if (stopping) return;
    stopping = true;
    if (scopeEmpty()) { finishTermination(true); return; }
    if (!preAnchorFailure && control && !control.destroyed && control.writable) {
      try {
        stopCommandSent = true;
        control.write('K', error => { if (error) fail(error); });
      } catch (error) {
        stopCommandSent = false;
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    }
    const deadline = Date.now() + 2000;
    const poll = () => {
      if (terminationDone !== undefined) return;
      if (scopeEmpty()) { finishTermination(true); return; }
      if (Date.now() >= deadline) { finishTermination(false); return; }
      setTimeout(poll, 25);
    };
    poll();
  };
  const onLine = (line: string): void => {
    const anchorMatch = /^anchor ([0-9]+)$/.exec(line);
    if (anchorMatch) {
      const value = Number(anchorMatch[1]);
      if (pgid !== undefined || state !== 'initial' || !Number.isSafeInteger(value) || value <= 1) {
        fail(new Error('Invalid launcher protocol'));
      } else pgid = value;
      return;
    }
    if (pgid === undefined && line !== 'error fork' && line !== 'error setpgid') { fail(new Error('Invalid launcher protocol')); return; }
    const match = /^(spawn|exit|signal|exec-error) ([0-9]+)( empty)?$/.exec(line);
    if (line === 'error pipe' || line === 'error fcntl' || line === 'error fork' || (pgid === undefined && line === 'error setpgid')) {
      if (state !== 'initial') { fail(new Error('Invalid launcher protocol')); return; }
      preAnchorFailure = pgid === undefined;
      state = 'not-executed';
      result = [null, null];
      child.emit('error', new Error(`Launcher ${line}`));
      terminate(() => {});
      maybeClose();
      return;
    }
    if (!match || (match[3] && match[1] !== 'exit' && match[1] !== 'signal')) { fail(new Error('Invalid launcher protocol')); return; }
    const value = Number(match[2]);
    if (!Number.isSafeInteger(value)) { fail(new Error('Invalid launcher protocol')); return; }
    if (match[1] === 'spawn' && state === 'initial' && value > 1) {
      child.pid = value;
      state = 'running';
    } else if (match[1] === 'exec-error' && state === 'initial' && value > 0) {
      state = 'not-executed';
      let code: string;
      try { code = getSystemErrorName(-value); } catch { code = `ERRNO_${value}`; }
      result = [null, null];
      child.emit('error', Object.assign(new Error(`spawn ${options.file} ${code}`), { code, errno: -value, syscall: `spawn ${options.file}`, path: options.file, spawnargs: options.args }));
      terminate(() => {});
      maybeClose();
    } else if ((match[1] === 'exit' || match[1] === 'signal') && state === 'running') {
      const signal = match[1] === 'signal' ? signals.get(value) : undefined;
      if ((match[1] === 'exit' && value > 255) || (match[1] === 'signal' && !signal)) { fail(new Error('Invalid launcher status')); return; }
      state = 'exited';
      const status: RootStatus = match[1] === 'exit' ? [value, null] : [null, signal!];
      if (match[3]) exitOnControlClose = status;
      else reportExit(status);
    } else if (state !== 'not-executed' || (match[1] !== 'exit' && match[1] !== 'signal')) {
      fail(new Error('Invalid launcher protocol'));
    }
  };
  control?.on('data', (chunk: Buffer) => {
    if (failed) return;
    buffer += chunk.toString('utf8');
    if (buffer.length > 4096) { fail(new Error('Launcher protocol exceeds limit')); return; }
    let end: number;
    while (!failed && (end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      onLine(line);
    }
  });
  control?.on('error', fail);
  const controlEnded = () => {
    if (!failed && (buffer || (!stopCommandSent && state !== 'exited' && state !== 'not-executed'))) {
      fail(new Error('Launcher control channel closed before root status'));
    }
  };
  control?.on('end', controlEnded);
  control?.once('close', () => {
    controlClosed = true;
    controlEnded();
    if (exitOnControlClose) reportExit(exitOnControlClose);
    else if (!result && state !== 'not-executed') {
      state = 'unknown';
      reportExit([null, null]);
    }
  });
  anchor.on('exit', () => { outerExited = true; });
  anchor.on('error', error => {
    if (anchor.pid === undefined && pgid === undefined && state === 'initial') {
      state = 'not-executed';
      anchorSpawnFailed = true;
      result = [null, null];
      child.emit('error', error);
      maybeClose();
    } else fail(error);
  });
  return { child, scopeEmpty, terminate };
}
