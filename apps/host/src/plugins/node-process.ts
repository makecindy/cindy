import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import {
  adaptPluginNodeProcess, applyHarnessModelEnv, mergeMissingEnv, pluginNodeEnvironment,
  resolvePluginProcessCwd, type PluginNodeProcess,
} from '../../../desktop/src/main/cindy-brain/nodeRuntimeProcessAdapter.js';
import { createPluginControlPipe } from '../../../desktop/src/main/cindy-brain/nodeRuntimePipe.js';
import {
  GhostNodeRuntimeBroker,
  resolvePluginChildCwd,
  type GhostNodeRuntimeBrokerDeps,
  type ResolvePluginChildExtraEnv,
} from '../../../desktop/src/main/cindy-brain/nodeRuntimeBroker.js';
import { toolchainThreadCapEnv } from '../../../desktop/src/main/maker-host/toolchain-thread-cap.js';

export function createNodePluginProcessFactory(workerEntry: string, assertNewWork?: () => void) {
  return (
    entryPath: string,
    cwd: string,
    ghostId: string,
    childArgs?: string[],
    inheritEnv = false,
    _harnessProxy?: string,
    resolveExtraEnv?: ResolvePluginChildExtraEnv,
    overrideEnv?: Readonly<Record<string, string>>,
  ) => {
    assertNewWork?.();
    if (childArgs !== undefined) {
      const env = pluginNodeEnvironment(ghostId, process.env, inheritEnv);
      mergeMissingEnv(env, resolveExtraEnv?.(env));
      applyHarnessModelEnv(env, overrideEnv);
      const child = spawn(process.execPath, [entryPath, ...childArgs], {
        cwd: resolvePluginChildCwd(cwd, path.dirname(entryPath)), env,
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      const events = new EventEmitter();
      const native = Object.assign(events, {
        stdout: child.stdout, stderr: child.stderr,
        postMessage(message: unknown) {
          const value = message as { type?: string; chunk?: string };
          if (value.type === 'stdin-b64' && typeof value.chunk === 'string') {
            child.stdin.write(Buffer.from(value.chunk, 'base64'));
          } else if (value.type === 'stdin-end') child.stdin.end();
        },
        kill: () => child.kill(),
      }) as PluginNodeProcess;
      Object.defineProperty(native, 'pid', { get: () => child.pid });
      child.once('spawn', () => { events.emit('spawn'); events.emit('message', { type: 'ready' }); });
      child.once('error', () => events.emit('error', 'spawn-failed', 'plugin child'));
      child.once('exit', code => events.emit('exit', code));
      child.stdin.on('error', () => events.emit('error', 'stdin-closed', 'plugin child'));
      return adaptPluginNodeProcess(native, true);
    }
    const child = spawn(process.execPath, [workerEntry, entryPath], {
      cwd: resolvePluginProcessCwd(), env: pluginNodeEnvironment(ghostId, process.env, inheritEnv),
      stdio: ['ignore', 'pipe', 'pipe', 'overlapped'], windowsHide: true,
    });
    const control = child.stdio[3] as Duplex;
    const events = new EventEmitter();
    const pipe = createPluginControlPipe(control,
      message => events.emit('message', message),
      () => { child.kill(); events.emit('error', 'control-disconnected', 'plugin worker'); });
    const native = Object.assign(events, {
      stdout: child.stdout, stderr: child.stderr,
      postMessage: pipe.send,
      kill: () => child.kill(),
    }) as PluginNodeProcess;
    Object.defineProperty(native, 'pid', { get: () => child.pid });
    child.once('spawn', () => events.emit('spawn'));
    child.once('error', () => { pipe.dispose(); events.emit('error', 'spawn-failed', 'plugin worker'); });
    child.once('exit', code => { pipe.dispose(); events.emit('exit', code); });
    return adaptPluginNodeProcess(native, childArgs !== undefined);
  };
}

export function createHostNodeRuntimeBroker(
  workerEntry: string,
  deps: Omit<GhostNodeRuntimeBrokerDeps, 'spawnProcess' | 'spawnChildProcess'>,
  assertNewWork?: () => void,
) {
  const spawn = createNodePluginProcessFactory(workerEntry, assertNewWork);
  return new GhostNodeRuntimeBroker({
    ...deps,
    spawnProcess: (entryPath, cwd, ghostId, inheritEnv) => spawn(entryPath, cwd, ghostId, undefined, inheritEnv),
    spawnChildProcess: spawn,
    resolveLocalHarnessExtraEnv: deps.resolveLocalHarnessExtraEnv ?? toolchainThreadCapEnv,
  });
}
