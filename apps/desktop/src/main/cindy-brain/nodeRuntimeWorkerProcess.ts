import { EventEmitter } from 'node:events';
import { createRequire, runMain } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import type { GhostNodeChildToWorkerMessage } from '../../shared/ghost.js';
import { GHOST_NODE_CHILD_MODE_FLAG, GHOST_NODE_STDIO_B64_MAX_CHARS } from '../../shared/ghost.js';
import { installVirtualStdin } from './nodeRuntimeVirtualStdin.js';
import { NodeRequestScopes } from './nodeRequestScope.js';
import { NodeDeviceAuthorizationClient } from './nodeDeviceAuthorizationClient.js';
import { NodeHostServicesClient } from './nodeHostServicesClient.js';
import { NodeAuthorizationClient } from './nodeAuthorizationClient.js';

export interface NodeWorkerParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function runNodeRuntimeWorker(parentPort: NodeWorkerParentPort, entryPath: string, args: string[] = []) {
const childMode = args[0] === GHOST_NODE_CHILD_MODE_FLAG;
const childArgs = childMode ? args.slice(1) : [];

if (!parentPort) throw new Error('Node 插件工作进程缺少 parentPort');
if (
  typeof entryPath !== 'string' ||
  !path.isAbsolute(entryPath) ||
  !/\.(?:c?js)$/.test(entryPath)
) {
  throw new Error('Node 插件工作进程入口不合法');
}

const virtualStdin = installVirtualStdin(process);
const requestScopes = new NodeRequestScopes();
const deviceAuthorization = new NodeDeviceAuthorizationClient(requestScopes, (message) =>
  parentPort.postMessage(message),
);
const hostServices = new NodeHostServicesClient(requestScopes, message => parentPort.postMessage(message));
const authorization = new NodeAuthorizationClient(requestScopes, message => parentPort.postMessage(message));

interface ChildHandleInternal {
  stdout: PassThrough;
  stderr: PassThrough;
  events: EventEmitter;
  exited: boolean;
}

const childHandles = new Map<string, ChildHandleInternal>();
const pendingSpawns = new Map<
  string,
  { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
>();
let nextSpawnReq = 1;

function handleChildControlMessage(m: GhostNodeChildToWorkerMessage): void {
  if (m.type === 'spawn-child-result') {
    const pending = pendingSpawns.get(m.reqId);
    if (!pending) return;
    pendingSpawns.delete(m.reqId);
    clearTimeout(pending.timer);
    if (!m.ok) {
      pending.reject(new Error(m.message));
      return;
    }
    const internal: ChildHandleInternal = {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      events: new EventEmitter(),
      exited: false,
    };
    childHandles.set(m.childId, internal);
    const childId = m.childId;
    const handle = {
      pid: m.pid,
      stdout: internal.stdout,
      stderr: internal.stderr,
      stdin: {
        write(chunk: string | Uint8Array): boolean {
          if (internal.exited) return false;
          parentPort!.postMessage({
            type: 'child-stdin',
            childId,
            b64: Buffer.from(chunk as Uint8Array).toString('base64'),
          });
          return true;
        },
        end(): void {
          if (internal.exited) return;
          parentPort!.postMessage({ type: 'child-stdin-end', childId });
        },
      },
      get killed() {
        return internal.exited;
      },
      kill(): boolean {
        if (internal.exited) return false;
        parentPort!.postMessage({ type: 'child-kill', childId });
        return true;
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        internal.events.on(event, listener);
        return handle;
      },
      once(event: string, listener: (...args: unknown[]) => void) {
        internal.events.once(event, listener);
        return handle;
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        internal.events.off(event, listener);
        return handle;
      },
    };
    pending.resolve(handle);
    return;
  }
  if (m.type === 'device-authorize-result' || m.type === 'plugin-authorize-result' || m.type === 'node-host-result') return;
  const internal = childHandles.get(m.childId);
  if (!internal) return;
  if (m.type === 'child-stdout') {
    internal.stdout.write(Buffer.from(m.b64, 'base64'));
  } else if (m.type === 'child-stderr') {
    internal.stderr.write(Buffer.from(m.b64, 'base64'));
  } else if (m.type === 'child-exit') {
    childHandles.delete(m.childId);
    internal.exited = true;
    internal.stdout.end();
    internal.stderr.end();
    internal.events.emit('exit', m.code, null);
    internal.events.emit('close', m.code, null);
  }
}

function spawnEntry(entry: string, args?: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const rpcId = requestScopes.currentRpcId();
    const reqId = `r${nextSpawnReq++}`;
    const timer = setTimeout(() => {
      pendingSpawns.delete(reqId);
      reject(new Error('spawnEntry 等待宿主答复超时'));
    }, 15_000);
    timer.unref?.();
    pendingSpawns.set(reqId, { resolve, reject, timer });
    parentPort!.postMessage({
      type: 'spawn-child',
      reqId,
      entry,
      ...(rpcId !== undefined ? { rpcId } : {}),
      ...(args !== undefined ? { args } : {}),
    });
  });
}

parentPort.on('message', (event) => {
  const data = event.data;
  if (!isRecord(data)) return;
  if (data.type === 'stdin' && typeof data.chunk === 'string') {
    if (Buffer.byteLength(data.chunk, 'utf8') <= 1024 * 1024) {
      requestScopes.feed(data.chunk, (chunk) => virtualStdin.feed(chunk));
    }
    return;
  }
  if (!childMode && data.type === 'request-settled' && typeof data.rpcId === 'string') {
    requestScopes.finish(data.rpcId);
    deviceAuthorization.finish(data.rpcId);
    authorization.finish(data.rpcId);
    hostServices.finish(data.rpcId);
    return;
  }
  if (!childMode && data.type === 'device-authorize-result') {
    deviceAuthorization.reply(data);
    return;
  }
  if (!childMode && data.type === 'node-host-result') { hostServices.reply(data); return; }
  if (!childMode && data.type === 'plugin-authorize-result') {
    authorization.reply(data);
    return;
  }
  if (data.type === 'stdin-b64' && typeof data.chunk === 'string') {
    if (data.chunk.length <= GHOST_NODE_STDIO_B64_MAX_CHARS) virtualStdin.feed(Buffer.from(data.chunk, 'base64'));
    return;
  }
  if (data.type === 'stdin-end') {
    virtualStdin.end();
    return;
  }
  if (!childMode && typeof data.type === 'string' && data.type.startsWith('child-')) {
    handleChildControlMessage(data as GhostNodeChildToWorkerMessage);
    return;
  }
  if (!childMode && data.type === 'spawn-child-result') {
    handleChildControlMessage(data as unknown as GhostNodeChildToWorkerMessage);
  }
});

parentPort.postMessage({ type: 'ready' });
try {
  Object.defineProperty(process, 'parentPort', {
    configurable: true,
    value: undefined,
  });
} catch {
}

if (childMode) {
  process.argv = [process.argv[0], entryPath, ...childArgs];
  return runMain(entryPath);
} else {
  Object.defineProperty(globalThis, 'cindy', {
    configurable: false, enumerable: false, writable: false,
    value: Object.freeze({ host: Object.freeze({ call: (server: string, tool: string, args: Record<string, unknown> = {}) =>
      hostServices.hostCall(server, tool, args) }),
      fetch: (request: Record<string, unknown>) => hostServices.network({ ...request, op: 'fetch' }),
      network: Object.freeze(Object.fromEntries(['open', 'read', 'send', 'close'].map(op => [op,
        (request: Record<string, unknown>) => hostServices.network({ ...request, op }),
      ]))),
    }),
  });
  Object.defineProperty(globalThis, '__CINDY_NODE__', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: Object.freeze({ spawnEntry, bindDeviceAuthorization: () => deviceAuthorization.bind(),
      bindHostServices: () => hostServices.bind(),
      bindAuthorization: () => authorization.bind() }),
  });
}

const requireFromWorker = createRequire(entryPath);
requireFromWorker(entryPath);

}
