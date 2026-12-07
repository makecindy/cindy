import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { utilityProcess } from 'electron';
import { adaptPluginNodeProcess, pluginNodeEnvironment } from '../cindy-brain/nodeRuntimeProcessAdapter.js';
import { GHOST_NODE_CHILD_MODE_FLAG } from '../../shared/ghost.js';
import { configurePreRunNodeScriptSpawner } from './pre-run-hook.js';
import { PRE_RUN_HOOK_UTILITY_SERVICE_NAME } from './pre-run-hook-protocol.js';

/** Reuse the shipped utilityProcess bootstrap in raw child mode: no plugin APIs or broker
 * authorization are exposed. RunAsNode stays disabled. stdin remains a normal byte stream. */
configurePreRunNodeScriptSpawner((script, cwd, env) => {
  const baseEnv = pluginNodeEnvironment('schedule-hook');
  const childEnv = env?.CINDY_PR_WEBHOOK_HEALTHY === '1'
    ? { ...baseEnv, CINDY_PR_WEBHOOK_HEALTHY: '1' }
    : baseEnv;
  const child = utilityProcess.fork(path.join(__dirname, 'nodeRuntimeWorkerProcess.desktop.js'),
    [script, GHOST_NODE_CHILD_MODE_FLAG], { cwd, env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'], serviceName: PRE_RUN_HOOK_UTILITY_SERVICE_NAME });
  const worker = adaptPluginNodeProcess(child, true);
  const events = new EventEmitter();
  let spawned = false;
  child.once('spawn', () => { spawned = true; });
  let ready = false;
  const waiting: Array<() => void> = [];
  const whenReady = (fn: () => void) => { if (ready) fn(); else waiting.push(fn); };
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      whenReady(() => {
        try { worker.stdin.write(chunk.toString('base64')); callback(); }
        catch (error) { callback(error as Error); }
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
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(drainTimer);
    if (streams !== 0) {
      for (const pipe of [child.stdout, child.stderr]) {
        if (pipe instanceof Readable) pipe.destroy();
      }
    }
    events.emit('close', exitCode, signalCode);
  };
  for (const stream of [worker.stdout, worker.stderr]) {
    (stream as NodeJS.ReadableStream).once('end', () => {
      streams--;
      if (exited && streams === 0) close();
    });
  }
  worker.once('spawn', () => { ready = true; for (const fn of waiting.splice(0)) fn(); });
  worker.on('error', error => { stdin.destroy(error); events.emit('error', error); });
  worker.on('exit', (code, signal) => {
    // A short-lived hook can exit before its stdin-ready message arrives.
    exitCode = spawned || ready ? code : null;
    signalCode = signal;
    exited = true;
    events.emit('exit', exitCode, signal);
    // Windows may omit EOF on an unused pipe. Give pending output a bounded
    // opportunity to arrive after the native exit notification.
    if (streams === 0) close();
    else drainTimer = setTimeout(close, 100);
  });
  Object.defineProperties(events, {
    pid: { get: () => worker.pid }, exitCode: { get: () => exitCode }, signalCode: { get: () => signalCode },
    killed: { get: () => worker.killed },
  });
  return Object.assign(events, { stdin, stdout: worker.stdout, stderr: worker.stderr,
    kill: (signal?: NodeJS.Signals) => worker.kill(signal) }) as unknown as ChildProcess;
});
