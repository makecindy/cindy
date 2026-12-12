import { createRequire } from 'node:module';
import { runNodeRuntimeWorker, type NodeWorkerParentPort } from './nodeRuntimeWorkerProcess.js';

const parentPort = (process as unknown as { parentPort?: NodeWorkerParentPort & {
  removeListener(event: 'message', listener: (event: { data: unknown }) => void): void;
} }).parentPort;
if (!parentPort) throw new Error('Node 插件工作进程缺少 parentPort');

if (process.platform === 'win32' && process.argv[4] === '--cindy-pre-run-job') {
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
        runNodeRuntimeWorker(port, process.argv[2], process.argv.slice(3, 4));
      } else {
        throw new Error('Invalid Job handshake');
      }
    } catch {
      process.exit(1);
    }
  };
  port.on('message', onMessage);
} else {
  runNodeRuntimeWorker(parentPort, process.argv[2], process.argv.slice(3));
}
