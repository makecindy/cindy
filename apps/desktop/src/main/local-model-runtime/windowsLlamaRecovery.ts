import { createLogger } from '../logger.js';
import { createConnection } from 'node:net';
import { visitWindowsListener, type VisitWindowsListener, type WindowsListenerIdentity } from './windowsLlamaListener.js';

async function ownerSocketClosed(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (closed: boolean) => { socket.destroy(); resolve(closed); };
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'));
    socket.setTimeout(1_000, () => finish(false));
  });
}

export function createWindowsLlamaRecovery(visit: VisitWindowsListener = visitWindowsListener, closed = ownerSocketClosed) {
  return {
    async capture(port: number, pid: number | undefined, signal: AbortSignal) {
      const identity = pid ? await visit(port, pid, signal).catch(() => undefined) : undefined;
      if (!identity && !signal.aborted) {
        createLogger('llamacpp-runtime').warn('Windows listener identity unavailable; automatic recovery disabled for this launch');
      }
      return identity;
    },
    async reclaim(port: number, record: {
      identity?: { version?: unknown; port?: number; token?: unknown };
      windowsListener?: Partial<WindowsListenerIdentity>;
    } | null, signal: AbortSignal, assertWritable: () => void) {
      const owner = record?.identity;
      const ownerPort = owner?.port;
      const saved = record?.windowsListener;
      if (owner?.version !== 1 || typeof owner.token !== 'string' || !owner.token ||
          typeof ownerPort !== 'number' || !Number.isInteger(ownerPort) || ownerPort <= 0 || ownerPort > 65535 ||
          !saved || typeof saved.pid !== 'number' || !Number.isSafeInteger(saved.pid) || saved.pid <= 0 ||
          typeof saved.created !== 'string' || !/^[1-9]\d{0,18}$/.test(saved.created) ||
          !await closed(ownerPort)) throw new Error('PORT_CONFLICT');
      signal.throwIfAborted();
      assertWritable();
      await visit(port, saved.pid, signal, async actual => {
        if (actual.pid !== saved.pid || actual.created !== saved.created) throw new Error('PORT_CONFLICT');
        if (!await closed(ownerPort)) throw new Error('PORT_CONFLICT');
        signal.throwIfAborted();
        assertWritable();
      });
    },
  };
}
