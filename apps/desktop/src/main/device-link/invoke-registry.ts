import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { createLogger } from '../logger';
import { measureTraceOperation, TRACE_OPERATIONS } from '../performance-trace/measure';
import { createInvokeRegistry } from './invokeRegistryCore.js';

const log = createLogger('device-link-invoke-registry');

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

const handlers = createInvokeRegistry();
export function registerDeviceLinkInvokeHandler(channel: string, handler: (...args: unknown[]) => unknown): void {
  handlers.register(channel, args => handler(...args));
}

function register(channel: string, handler: InvokeHandler): void {
  registerDeviceLinkInvokeHandler(channel, (...args) => handler({
    sender: undefined, frameId: -1, processId: -1,
  } as unknown as IpcMainInvokeEvent, ...args));
}
let installed = false;

const MIN_EXPECTED_HANDLERS = 50;

const SENTINEL_CHANNELS: readonly string[] = [
  'maker:create-session',
  'maker:send',
  'local-db:sessions:list',
  'maker:remote-resources:list',
  'local-db:history:query',
  'maker:schedule:list',
  'maker:schedule:list-sidebar-index-runs',
];

export function installInvokeCapture(): void {
  if (installed) return;
  installed = true;

  const original = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel: string, listener: InvokeHandler) => {
    const measured: InvokeHandler = TRACE_OPERATIONS.has(channel)
      ? (event, ...args) => measureTraceOperation(channel, () => listener(event, ...args))
      : listener;
    register(channel, measured);
    return original(channel, measured);
  }) as typeof ipcMain.handle;

  const originalRemove = ipcMain.removeHandler.bind(ipcMain);
  ipcMain.removeHandler = ((channel: string) => {
    handlers.remove(channel);
    return originalRemove(channel);
  }) as typeof ipcMain.removeHandler;

  log.info('ipcMain.handle capture installed');
}

export function assertCaptureHealthy(): void {
  const missing = SENTINEL_CHANNELS.filter((c) => !handlers.has(c));
  if (missing.length > 0) {
    log.error(
      `invoke capture missing critical channels: ${missing.join(', ')} — ` +
        'installInvokeCapture ran too late; remote control dispatch is broken for these',
    );
  }
  if (handlers.size() < MIN_EXPECTED_HANDLERS) {
    log.warn(
      `invoke capture only saw ${handlers.size()} handlers (expected >= ${MIN_EXPECTED_HANDLERS}); ` +
        'installInvokeCapture may have run too late — remote control dispatch will be incomplete',
    );
  } else if (missing.length === 0) {
    log.info(`invoke capture healthy: ${handlers.size()} handlers registered`);
  }
}

export async function dispatchLocalInvoke(channel: string, args: unknown[]): Promise<unknown> {
  return handlers.dispatch(channel, args);
}

export const __testing = {
  reset(): void {
    handlers.clear();
    installed = false;
  },
  register(channel: string, handler: InvokeHandler): void {
    register(channel, handler);
  },
  size: () => handlers.size(),
};
