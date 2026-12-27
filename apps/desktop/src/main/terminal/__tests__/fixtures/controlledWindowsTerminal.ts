import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import workerThreads from 'node:worker_threads';
import type { IPty } from 'node-pty';
import { vi } from 'vitest';

import type { PtySpawnFn } from '../../ptyFactory';

const nodeRequire = createRequire(import.meta.url);
const WINDOWS_MODULES = ['windowsTerminal', 'windowsPtyAgent', 'windowsConoutConnection']
  .map((name) => nodeRequire.resolve(`node-pty/lib/${name}`));
const CONOUT_WORKER_READY = 1;
const PROCESS_ID = 4321;

class ControlledSocket extends EventEmitter {
  destroyed = false;
  readonly setEncoding = vi.fn();
  readonly connect = vi.fn();
  readonly write = vi.fn();

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    queueMicrotask(() => this.emit('close'));
  }
}

class ControlledWorker extends EventEmitter {
  readonly terminate = vi.fn(async () => {
    this.emit('exit', 1);
    return 1;
  });
}

function forgetWindowsModules(): void {
  for (const file of WINDOWS_MODULES) delete nodeRequire.cache[file];
}

function withPatched<T>(patches: Array<[target: object, key: string, value: unknown]>, run: () => T): T {
  const originals = patches.map(([target, key]) => [target, key, Reflect.get(target, key)] as const);
  try {
    for (const [target, key, value] of patches) Reflect.set(target, key, value);
    return run();
  } finally {
    for (const [target, key, value] of originals) Reflect.set(target, key, value);
  }
}

export function createControlledWindowsTerminal() {
  let onNativeExit: ((code: number) => void) | undefined;
  let agent: { innerPid: number } | undefined;
  const sockets: ControlledSocket[] = [];
  const workers: ControlledWorker[] = [];
  const native = {
    startProcess: vi.fn(() => ({ fd: -1, pty: 1, conin: 'controlled-conin', conout: 'controlled-conout' })),
    connect: vi.fn((...args: unknown[]) => {
      onNativeExit = args[5] as (code: number) => void;
      return { pid: PROCESS_ID };
    }),
    kill: vi.fn(),
  };

  const spawn: PtySpawnFn = (command, args, options) => {
    forgetWindowsModules();
    try {
      const { WindowsTerminal } = nodeRequire('node-pty/lib/windowsTerminal') as {
        WindowsTerminal: new (...params: Parameters<PtySpawnFn>) => IPty;
      };
      const pty = withPatched([
        [nodeRequire('node-pty/lib/utils') as object, 'loadNativeModule', () => ({ dir: '', module: native })],
        [fs, 'openSync', () => -1],
        [net, 'Socket', class extends ControlledSocket {
          constructor() {
            super();
            sockets.push(this);
          }
        }],
        [workerThreads, 'Worker', class extends ControlledWorker {
          constructor() {
            super();
            workers.push(this);
          }
        }],
      ], () => new WindowsTerminal(command, args, { ...options, encoding: undefined }));
      agent = (pty as unknown as { _agent: { innerPid: number } })._agent;
      return pty;
    } finally {
      forgetWindowsModules();
    }
  };

  return {
    spawn,
    native,
    sockets,
    workers,
    innerPid: () => agent?.innerPid,
    outputWorkerReady: () => workers[0].emit('message', CONOUT_WORKER_READY),
    outputWorkerFailed: () => workers[0].emit('error', new Error('conout worker failed')),
    outputConnected: () => sockets[0].emit('connect'),
    processExited: (code: number) => onNativeExit?.(code),
  };
}
