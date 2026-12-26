import { createRequire } from 'node:module';
import { GHOST_NODE_CHILD_MODE_FLAG } from '../../shared/ghost.js';
import { runNodeRuntimeWorker, type NodeWorkerParentPort } from './nodeRuntimeWorkerProcess.js';

const parentPort = (process as unknown as { parentPort?: NodeWorkerParentPort & {
  removeListener(event: 'message', listener: (event: { data: unknown }) => void): void;
} }).parentPort;
if (!parentPort) throw new Error('Node 插件工作进程缺少 parentPort');

if (process.platform === 'win32' && process.argv[3] === '--cindy-pre-run-job') {
  const port = parentPort;
  let state = 'start';
  let nonce = '';
  let host: { join(handle: string): void } | undefined;
  const timer = setTimeout(() => process.exit(1), 15_000);
  const onMessage = (event: { data: unknown }) => {
    const message = event.data as Record<string, unknown> | null;
    try {
      if (!message || typeof message !== 'object') throw new Error('Invalid Job handshake');
      if (state === 'start' && message.type === 'job-start' && typeof message.nonce === 'string' &&
          typeof message.pid === 'number' && typeof message.addon === 'string') {
        const requireNative = createRequire(__filename);
        const { UtilityJobHost } = requireNative(message.addon) as { UtilityJobHost: new (pid: number) => { join(handle: string): void } };
        host = new UtilityJobHost(message.pid);
        nonce = message.nonce;
        state = 'ack';
        port.postMessage({ type: 'job-opened', nonce });
      } else if (state === 'ack' && message.type === 'job-ack' && message.nonce === nonce && typeof message.handle === 'string') {
        host!.join(message.handle);
        host = undefined;
        state = 'allow';
        port.postMessage({ type: 'job-joined', nonce });
      } else if (state === 'allow' && message.type === 'job-allow' && message.nonce === nonce) {
        state = 'done';
        clearTimeout(timer);
        port.removeListener('message', onMessage);
        runNodeRuntimeWorker(port, process.argv[2], [GHOST_NODE_CHILD_MODE_FLAG]);
      } else {
        throw new Error('Invalid Job handshake');
      }
    } catch {
      process.exit(1);
    }
  };
  port.on('message', onMessage);
} else if (process.platform !== 'win32' && process.argv[3] === '--cindy-pre-run-group') {
  const port = parentPort;
  let state = 'start';
  let nonce = '';
  let addon = '';
  let pgid = 0;
  const timer = setTimeout(() => process.exit(1), 15_000);
  const onMessage = (event: { data: unknown }) => {
    const message = event.data as Record<string, unknown> | null;
    try {
      if (!message || typeof message !== 'object') throw new Error('Invalid process group handshake');
      if (state === 'start' && message.type === 'group-start' && typeof message.nonce === 'string' &&
          typeof message.addon === 'string' && typeof message.pgid === 'number' && Number.isSafeInteger(message.pgid) && message.pgid > 1 && message.pid === process.pid) {
        nonce = message.nonce;
        addon = message.addon;
        pgid = message.pgid;
        state = 'ack';
        port.postMessage({ type: 'group-opened', nonce, pid: process.pid, pgid });
      } else if (state === 'ack' && message.type === 'group-ack' && message.nonce === nonce && message.pid === process.pid && message.pgid === pgid) {
        const native = createRequire(__filename)(addon) as { joinProcessGroup(pgid: number): number };
        const pid = native.joinProcessGroup(pgid);
        if (pid !== process.pid) throw new Error('Invalid process group');
        state = 'allow';
        port.postMessage({ type: 'group-joined', nonce, pid, pgid });
      } else if (state === 'allow' && message.type === 'group-allow' && message.nonce === nonce && message.pid === process.pid && message.pgid === pgid) {
        state = 'done';
        clearTimeout(timer);
        port.removeListener('message', onMessage);
        runNodeRuntimeWorker(port, process.argv[2], [GHOST_NODE_CHILD_MODE_FLAG]);
      } else {
        throw new Error('Invalid process group handshake');
      }
    } catch {
      process.exit(1);
    }
  };
  port.on('message', onMessage);
} else {
  runNodeRuntimeWorker(parentPort, process.argv[2], process.argv.slice(3));
}
