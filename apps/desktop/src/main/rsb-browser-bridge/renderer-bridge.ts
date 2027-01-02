import type { WebContents } from 'electron';
import { ipcMain } from 'electron';

import {
  RSB_BROWSER_BRIDGE_TAB_OP_REQUEST_CHANNEL,
  RSB_BROWSER_BRIDGE_TAB_OP_RESULT_CHANNEL,
  type RsbBrowserBridgeTabOp,
  type RsbBrowserBridgeTabOpRequest,
  type RsbBrowserBridgeTabOpResult,
} from '../../shared/rsbBrowserBridge.js';

interface BridgeLogger {
  warn(message: string, ...args: unknown[]): void;
}

interface PendingRequest {
  sender: WebContents;
  resolve: (result: RsbBrowserBridgeTabOpResult) => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
}

export interface AdditionalListHost {
  webContents: WebContents;
  tabIds: readonly string[];
}

export interface RendererBridgeOptions {
  getHostWebContents: (op?: RsbBrowserBridgeTabOp) => WebContents | null;
  getAdditionalListHostsForSession?: (sessionId: string) => AdditionalListHost[];
  ensureHost?: (sessionId?: string) => Promise<void>;
  isDetached?: () => boolean;
  logger: BridgeLogger;
  timeoutMs?: number;
}

let registered = false;
const pending = new Map<string, PendingRequest>();

export function registerTabOpResultHandler(opts: RendererBridgeOptions): void {
  if (registered) return;
  registered = true;

  ipcMain.handle(RSB_BROWSER_BRIDGE_TAB_OP_RESULT_CHANNEL, (event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') {
      return { ok: false, error: 'invalid result payload' };
    }
    const result = payload as RsbBrowserBridgeTabOpResult;
    if (typeof result.reqId !== 'string') {
      return { ok: false, error: 'missing reqId' };
    }
    const entry = pending.get(result.reqId);
    if (!entry) {
      opts.logger.warn('tab-op result for unknown reqId', { reqId: result.reqId });
      return { ok: true };
    }
    if (event.sender !== entry.sender) {
      return { ok: false, error: 'tab-op result sender does not match the request' };
    }
    pending.delete(result.reqId);
    clearTimeout(entry.timeout);
    entry.resolve(result);
    return { ok: true };
  });
}

export async function dispatchTabOp(
  op: RsbBrowserBridgeTabOp,
  opts: RendererBridgeOptions,
  assertActive?: () => void,
  dispatchOptions: { ensureHost?: boolean; targetWebContents?: WebContents } = {},
): Promise<RsbBrowserBridgeTabOpResult> {
  assertActive?.();
  if (dispatchOptions.ensureHost !== false && opts.ensureHost) {
    const sessionId = 'sessionId' in op ? op.sessionId : undefined;
    await opts.ensureHost(sessionId);
    assertActive?.();
  }
  const wc = dispatchOptions.targetWebContents ?? opts.getHostWebContents(op);
  if (!wc || wc.isDestroyed()) {
    return Promise.reject(new Error('host renderer not available'));
  }

  const reqId = `rsb-tab-op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const fullReq = { reqId, ...op } as RsbBrowserBridgeTabOpRequest;
  const timeoutMs = opts.timeoutMs ?? 5000;

  return new Promise<RsbBrowserBridgeTabOpResult>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pending.delete(reqId)) {
        reject(new Error(`tab-op '${op.op}' timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    pending.set(reqId, { sender: wc, resolve, reject, timeout });
    try {
      assertActive?.();
      wc.send(RSB_BROWSER_BRIDGE_TAB_OP_REQUEST_CHANNEL, fullReq);
    } catch (err) {
      if (pending.delete(reqId)) {
        clearTimeout(timeout);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

export function _resetRendererBridgeForTests(): void {
  registered = false;
  for (const entry of pending.values()) {
    clearTimeout(entry.timeout);
    entry.reject(new Error('bridge reset (test)'));
  }
  pending.clear();
}
