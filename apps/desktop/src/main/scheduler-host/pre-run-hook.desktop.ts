import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough, Readable, Writable } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { app, utilityProcess } from 'electron';
import { adaptPluginNodeProcess, pluginNodeEnvironment } from '../cindy-brain/nodeRuntimeProcessAdapter.js';
import { GHOST_NODE_CHILD_MODE_FLAG, GHOST_NODE_STDIO_B64_MAX_CHARS } from '../../shared/ghost.js';
import { configurePreRunNodeScriptSpawner } from './pre-run-hook.js';
import { PRE_RUN_HOOK_UTILITY_SERVICE_NAME } from './pre-run-hook-protocol.js';
import { PRE_RUN_REPORT_FILE_ENV } from './pre-run-hook-report.js';

configurePreRunNodeScriptSpawner((script, cwd, env) => {
  const baseEnv = pluginNodeEnvironment('schedule-hook');
  const childEnv = { ...baseEnv };
  delete childEnv[PRE_RUN_REPORT_FILE_ENV];
  if (env?.CINDY_PR_WEBHOOK_HEALTHY === '1') childEnv.CINDY_PR_WEBHOOK_HEALTHY = '1';
  const reportPath = env?.[PRE_RUN_REPORT_FILE_ENV];
  if (reportPath) childEnv[PRE_RUN_REPORT_FILE_ENV] = reportPath;
  const windows = process.platform === 'win32';
  const addon = windows ? (app.isPackaged
    ? path.join(process.resourcesPath, 'windows-process-job', 'cindy-windows-process-job.node')
    : path.join(app.getAppPath(), 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node')) : undefined;
  const job = addon ? new (createRequire(__filename)(addon) as { UtilityJob: new () => {
    handle: string; containsOnlyProcess(pid: number): boolean; activeProcesses(): number;
    terminate(code: number): void; release(): boolean;
  } }).UtilityJob() : undefined;
  const groupAddon = !windows ? (app.isPackaged
    ? path.join(process.resourcesPath, 'posix-process-group', `${process.platform}-${process.arch}`, 'cindy-posix-process-group.node')
    : path.join(app.getAppPath(), 'native', 'posix-process-group', 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-process-group.node')) : undefined;
  let child: ReturnType<typeof utilityProcess.fork>;
  let anchor: ChildProcess | undefined;
  let anchorControl: Duplex | undefined;
  const stopOrphan = (orphan: ReturnType<typeof utilityProcess.fork>) => {
    const stop = () => { try { orphan.kill(); } catch {} };
    orphan.on('error', () => {});
    orphan.once('spawn', stop);
    stop();
  };
  try {
    if (groupAddon) {
      const launcher = app.isPackaged
        ? path.join(process.resourcesPath, 'posix-scope-launcher', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher')
        : path.join(app.getAppPath(), 'native', 'posix-scope-launcher', 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher');
      anchor = spawn(launcher, ['--anchor'], { cwd, env: childEnv, detached: false, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
      anchorControl = anchor.stdio[3] as Duplex;
      if (!anchorControl) throw new Error('Anchor control pipe unavailable');
    }
    child = utilityProcess.fork(path.join(__dirname, 'nodeRuntimeWorkerProcess.desktop.js'),
      [script, GHOST_NODE_CHILD_MODE_FLAG, windows ? '--cindy-pre-run-job' : '--cindy-pre-run-group'], { cwd, env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'], serviceName: PRE_RUN_HOOK_UTILITY_SERVICE_NAME });
  } catch (error) {
    try { job?.release(); } catch {}
    if (anchor) {
      anchor.on('error', () => {});
      if (anchorControl) { anchorControl.on('error', () => {}); anchorControl.destroy(); }
      else { try { anchor.kill(); } catch {} }
    }
    throw error;
  }
  let spawned = false;
  let exitedForJob = false;
  let spawnFailed = false;
  const initialChildPid = child.pid;
  child.once('spawn', () => { spawned = true; });
  child.on('error', () => {
    if (!spawned && initialChildPid === undefined && child.pid === undefined) {
      spawnFailed = true;
      exitedForJob = true;
    }
  });
  let worker: ReturnType<typeof adaptPluginNodeProcess>;
  try { worker = adaptPluginNodeProcess(child, true); }
  catch (error) {
    try { job?.release(); } catch {}
    stopOrphan(child);
    if (anchor) { anchor.on('error', () => {}); anchorControl?.on('error', () => {}); anchorControl?.destroy(); }
    throw error;
  }
  const events = new EventEmitter();
  let ready = false;
  let jobReleased = false;
  let groupPid: number | undefined;
  let groupReleased = false;
  let anchorAlive = true;
  let anchorExited = false;
  let anchorReady = false;
  let allowSent = false;
  let workerSpawned = false;
  let cleanupRequested = false;
  let cancelled = false;
  let phase = 'spawn';
  const nonce = randomUUID();
  let handshakeTimer: NodeJS.Timeout | undefined;
  const scopeEmpty = () => {
    if (!job) {
      if (!exitedForJob || (spawnFailed && !anchorExited)) return false;
      if (groupReleased) return true;
      if (groupPid === undefined) return anchorExited && !allowSent;
      try { process.kill(-groupPid, 0); return false; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
        groupReleased = true;
        return true;
      }
    }
    if (jobReleased) return true;
    if (!exitedForJob || job.activeProcesses() !== 0 || !job.release()) return false;
    jobReleased = true;
    return true;
  };
  const cleanupGroup = () => {
    if (cleanupRequested) return;
    cleanupRequested = true;
    try {
      if (anchorAlive && anchorReady) anchorControl?.end('K');
      else anchorControl?.end();
    } catch { anchorControl?.destroy(); }
  };
  const failHandshake = () => {
    if (cancelled) return;
    cancelled = true;
    phase = 'failed';
    clearTimeout(handshakeTimer);
    try { job?.terminate(1); } catch {}
    cleanupGroup();
    child.kill();
    stdin.destroy();
    if (events.listenerCount('error')) events.emit('error', new Error(windows ? 'Windows utility Job handshake failed' : 'POSIX utility process group handshake failed'));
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
          child.postMessage({ type: 'job-allow', nonce });
          phase = 'done';
          clearTimeout(handshakeTimer);
        } else {
          failHandshake();
        }
      } catch { failHandshake(); }
    });
    child.once('exit', () => { exitedForJob = true; clearTimeout(handshakeTimer); });
  }
  if (groupAddon && anchor) {
    const startWorker = () => {
      if (!anchorReady || !workerSpawned || cancelled) return;
      phase = 'opened';
      try { child.postMessage({ type: 'group-start', nonce, addon: groupAddon, pgid: groupPid, pid: child.pid }); }
      catch { failHandshake(); }
    };
    handshakeTimer = setTimeout(failHandshake, 10_000);
    handshakeTimer.unref();
    let frame = Buffer.alloc(0);
    anchorControl!.on('data', (chunk: Buffer) => {
      if (cancelled) return;
      if (anchorReady || !Buffer.isBuffer(chunk) || frame.length + chunk.length > 32) { failHandshake(); return; }
      frame = Buffer.concat([frame, chunk]);
      if (!frame.includes(10)) return;
      const match = /^ready ([1-9][0-9]*)\n$/.exec(frame.toString('latin1'));
      const pid = match ? Number(match[1]) : NaN;
      if (!match || match[0].length !== frame.length || !Number.isSafeInteger(pid) || pid <= 1 || pid !== anchor!.pid || pid === process.pid) {
        failHandshake(); return;
      }
      groupPid = pid;
      anchorReady = true;
      startWorker();
    });
    const controlLost = () => { anchorAlive = false; if (!cancelled && !cleanupRequested) failHandshake(); };
    anchorControl!.on('error', controlLost);
    anchorControl!.on('end', controlLost);
    anchorControl!.on('close', controlLost);
    anchor.once('exit', () => {
      anchorExited = true;
      anchorAlive = false;
      if (!cancelled && !cleanupRequested) failHandshake();
    });
    anchor.on('error', () => { if (anchor!.pid === undefined) anchorExited = true; anchorAlive = false; if (!cancelled) failHandshake(); });
    child.once('spawn', () => {
      if (cancelled) { child.kill(); return; }
      workerSpawned = true;
      startWorker();
    });
    child.on('message', message => {
      if (cancelled || phase === 'done' || !message || typeof message !== 'object') return;
      const data = message as { type?: unknown; nonce?: unknown; pid?: unknown; pgid?: unknown };
      try {
        if (phase === 'opened' && data.type === 'group-opened' && data.nonce === nonce &&
            data.pid === child.pid && data.pgid === groupPid && anchorAlive) {
          phase = 'joined';
          child.postMessage({ type: 'group-ack', nonce, pid: child.pid, pgid: groupPid });
        } else if (phase === 'joined' && data.type === 'group-joined' && data.nonce === nonce &&
            anchorAlive && groupPid !== undefined && data.pgid === groupPid &&
            typeof child.pid === 'number' && child.pid > 1 && child.pid !== process.pid && data.pid === child.pid) {
          process.kill(-groupPid, 0);
          allowSent = true;
          child.postMessage({ type: 'group-allow', nonce, pid: child.pid, pgid: groupPid });
          phase = 'done';
          clearTimeout(handshakeTimer);
        } else {
          failHandshake();
        }
      } catch { failHandshake(); }
    });
    child.once('exit', () => {
      exitedForJob = true;
      if (!cancelled && phase !== 'done') failHandshake();
      else { clearTimeout(handshakeTimer); cleanupGroup(); }
    });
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
    if ((job || groupAddon) && !cancelled && phase !== 'done') { failHandshake(); return; }
    stdin.destroy(error);
    events.emit('error', error);
  });
  worker.on('exit', (code, signal) => {
    if (groupAddon && !cancelled && phase !== 'done') failHandshake();
    exitCode = phase === 'done' && (spawned || ready) ? code : null;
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
  return {
    child: observed,
    scopeEmpty,
    terminate(settled: (confirmed: boolean) => void) {
      cancelled = true;
      clearTimeout(handshakeTimer);
      try { job?.terminate(1); } catch {}
      cleanupGroup();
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
