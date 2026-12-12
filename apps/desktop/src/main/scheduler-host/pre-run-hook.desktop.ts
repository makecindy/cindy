import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough, Readable, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { app, utilityProcess } from 'electron';
import { adaptPluginNodeProcess, pluginNodeEnvironment } from '../cindy-brain/nodeRuntimeProcessAdapter.js';
import { GHOST_NODE_CHILD_MODE_FLAG, GHOST_NODE_STDIO_B64_MAX_CHARS } from '../../shared/ghost.js';
import { configurePreRunNodeScriptSpawner } from './pre-run-hook.js';
import { PRE_RUN_HOOK_UTILITY_SERVICE_NAME } from './pre-run-hook-protocol.js';

configurePreRunNodeScriptSpawner((script, cwd, env) => {
  const baseEnv = pluginNodeEnvironment('schedule-hook');
  const childEnv = env?.CINDY_PR_WEBHOOK_HEALTHY === '1'
    ? { ...baseEnv, CINDY_PR_WEBHOOK_HEALTHY: '1' }
    : baseEnv;
  const windows = process.platform === 'win32';
  const addon = windows ? (app.isPackaged
    ? path.join(process.resourcesPath, 'windows-process-job', 'cindy-windows-process-job.node')
    : path.join(app.getAppPath(), 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node')) : undefined;
  const job = addon ? new (createRequire(__filename)(addon) as { UtilityJob: new () => {
    handle: string; containsOnlyProcess(pid: number): boolean; activeProcesses(): number;
    terminate(code: number): void; release(): boolean;
  } }).UtilityJob() : undefined;
  let child: ReturnType<typeof utilityProcess.fork>;
  try {
    child = utilityProcess.fork(path.join(__dirname, 'nodeRuntimeWorkerProcess.desktop.js'),
      [script, GHOST_NODE_CHILD_MODE_FLAG, ...(windows ? ['--cindy-pre-run-job'] : [])], { cwd, env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'], serviceName: PRE_RUN_HOOK_UTILITY_SERVICE_NAME });
  } catch (error) {
    job?.release();
    throw error;
  }
  const worker = adaptPluginNodeProcess(child, true);
  const events = new EventEmitter();
  let spawned = false;
  child.once('spawn', () => { spawned = true; });
  let ready = false;
  let exitedForJob = false;
  let jobReleased = false;
  let cancelled = false;
  let phase = 'spawn';
  const nonce = randomUUID();
  let handshakeTimer: NodeJS.Timeout | undefined;
  const scopeEmpty = () => {
    if (!job || jobReleased) return true;
    if (!exitedForJob || job.activeProcesses() !== 0 || !job.release()) return false;
    jobReleased = true;
    return true;
  };
  const failHandshake = () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(handshakeTimer);
    try { job?.terminate(1); } catch {}
    child.kill();
    stdin.destroy();
    if (events.listenerCount('error')) events.emit('error', new Error('Windows utility Job handshake failed'));
  };
  if (job && addon) {
    handshakeTimer = setTimeout(failHandshake, 10_000);
    handshakeTimer.unref();
    child.once('spawn', () => {
      if (cancelled) { child.kill(); return; }
      phase = 'opened';
      try { child.postMessage({ type: 'job-start', nonce, pid: process.pid, addon }); }
      catch { failHandshake(); }
    });
    child.on('message', message => {
      if (cancelled || phase === 'done' || !message || typeof message !== 'object') return;
      const data = message as { type?: unknown; nonce?: unknown };
      try {
        if (phase === 'opened' && data.type === 'job-opened' && data.nonce === nonce) {
          phase = 'joined';
          child.postMessage({ type: 'job-ack', nonce, handle: job.handle });
        } else if (phase === 'joined' && data.type === 'job-joined' && data.nonce === nonce &&
            child.pid !== undefined && job.containsOnlyProcess(child.pid)) {
          phase = 'done';
          clearTimeout(handshakeTimer);
          child.postMessage({ type: 'job-allow', nonce });
        } else {
          failHandshake();
        }
      } catch { failHandshake(); }
    });
    child.once('exit', () => { exitedForJob = true; clearTimeout(handshakeTimer); });
  }
  const waiting: Array<() => void> = [];
  const whenReady = (fn: () => void) => { if (ready) fn(); else waiting.push(fn); };
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      whenReady(() => {
        try {
          const bytesPerMessage = Math.floor(GHOST_NODE_STDIO_B64_MAX_CHARS / 4) * 3;
          for (let offset = 0; offset < chunk.length; offset += bytesPerMessage) {
            worker.stdin.write(chunk.subarray(offset, offset + bytesPerMessage).toString('base64'));
          }
          callback();
        } catch (error) { callback(error as Error); }
      });
    },
    final(callback) {
      whenReady(() => { worker.sendControl?.({ type: 'stdin-end' }); callback(); });
    },
  });
  let exitCode: number | null = null;
  let signalCode: string | null = null;
  let exited = false;
  let streams = 2;
  let closed = false;
  let drainTimer: NodeJS.Timeout | undefined;
  const stderr = new PassThrough();
  (worker.stderr as NodeJS.ReadableStream).pipe(stderr, { end: false });
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(drainTimer);
    if (streams !== 0) {
      for (const pipe of [child.stdout, child.stderr]) {
        if (pipe instanceof Readable) pipe.destroy();
      }
    }
    stderr.end();
    events.emit('close', exitCode, signalCode);
  };
  for (const stream of [worker.stdout, worker.stderr]) {
    (stream as NodeJS.ReadableStream).once('end', () => {
      streams--;
      if (exited && streams === 0) close();
    });
  }
  worker.once('spawn', () => { ready = true; for (const fn of waiting.splice(0)) fn(); });
  worker.on('error', error => {
    if (job && !cancelled) { failHandshake(); return; }
    stdin.destroy(error);
    events.emit('error', error);
  });
  worker.on('exit', (code, signal) => {
    exitCode = spawned || ready ? code : null;
    signalCode = signal;
    exited = true;
    events.emit('exit', exitCode, signal);
    if (streams === 0) close();
    else drainTimer = setTimeout(() => {
      exitCode = null;
      const message = 'Node hook output drain timed out; output may be truncated';
      stderr.write(`\n${message}\n`);
      if (events.listenerCount('error')) events.emit('error', new Error(message));
      close();
    }, 750);
  });
  Object.defineProperties(events, {
    pid: { get: () => worker.pid }, exitCode: { get: () => exitCode }, signalCode: { get: () => signalCode },
    killed: { get: () => worker.killed },
  });
  const observed = Object.assign(events, { stdin, stdout: worker.stdout, stderr,
    kill: (signal?: NodeJS.Signals) => worker.kill(signal) }) as unknown as ChildProcess;
  if (!job) return observed;
  return {
    child: observed,
    scopeEmpty,
    terminate(settled: (confirmed: boolean) => void) {
      cancelled = true;
      clearTimeout(handshakeTimer);
      try { job.terminate(1); } catch {}
      if (!exitedForJob) child.kill();
      const deadline = Date.now() + 4_900;
      const poll = () => {
        try { if (scopeEmpty()) { settled(true); return; } } catch {}
        if (Date.now() >= deadline) { settled(false); return; }
        const timer = setTimeout(poll, 50);
        timer.unref();
      };
      poll();
    },
  };
});
