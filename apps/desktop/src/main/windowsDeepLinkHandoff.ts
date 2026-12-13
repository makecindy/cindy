import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export interface WindowsDeepLinkNative {
  isProcessElevated(): boolean;
  startDeepLinkServer(scope: string, receive: (message: string) => void): { close(): void };
  sendDeepLink(scope: string, message: string): boolean;
}

export const WINDOWS_PERSONAL_ACTIVATION_FLAG = '--cindy-version-taskbar-activation';
export const WINDOWS_PERSONAL_ACTIVATION_ACK = 42;

const MAX_MESSAGE_BYTES = 32_768;
const MAX_RECEIPTS = 256;
const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function requestId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const value = (data as Record<string, unknown>).cindyDeepLinkRequest;
  return typeof value === 'string' && requestIdPattern.test(value) ? value : null;
}

export function deepLinkRequestData(): { cindyDeepLinkRequest: string } {
  return { cindyDeepLinkRequest: randomUUID() };
}

function handoffScope(lockScopeDir: string): string {
  return createHash('sha256')
    .update(path.win32.resolve(lockScopeDir).toLowerCase())
    .digest('hex');
}

function send(native: WindowsDeepLinkNative, scope: string, url: string, id: string): boolean {
  if (native.isProcessElevated() || url.includes('\0')) return false;
  const message = JSON.stringify({ cindyDeepLinkRequest: id, url });
  return Buffer.byteLength(message) <= MAX_MESSAGE_BYTES && native.sendDeepLink(scope, message);
}

export function forwardWindowsLaunchActivation(options: {
  argv: readonly string[];
  lockScopeDir: string;
  deepLinkPrefix: string;
  loadNative: () => WindowsDeepLinkNative | null;
  onFailure: () => void;
}): boolean {
  if (options.argv.length !== 1) return false;
  try {
    const native = options.loadNative();
    return native !== null && send(
      native, handoffScope(options.lockScopeDir), `${options.deepLinkPrefix}focus`, randomUUID(),
    );
  } catch {
    options.onFailure();
    return false;
  }
}

export function createWindowsDeepLinkHandoff(options: {
  lockScopeDir: string;
  native: WindowsDeepLinkNative;
  isDeepLink: (url: string) => boolean;
  dispatch: (url: string, source: string) => void;
  onFailure: (stage: 'listen' | 'send' | 'receive') => void;
}) {
  const scope = handoffScope(options.lockScopeDir);
  const receipts = new Set<string>();
  let server: { close(): void } | undefined;
  let closed = false;

  function dispatch(url: string, data: unknown, source: string): void {
    if (closed) return;
    const id = requestId(data);
    if (id) {
      if (receipts.has(id)) return;
      if (receipts.size >= MAX_RECEIPTS) receipts.delete(receipts.keys().next().value!);
      receipts.add(id);
    }
    options.dispatch(url, source);
  }

  return {
    dispatch,
    start(): boolean {
      try {
        if (closed) return false;
        if (server) return true;
        if (!options.native.isProcessElevated()) return false;
        server = options.native.startDeepLinkServer(scope, (message) => {
          if (closed || Buffer.byteLength(message) > MAX_MESSAGE_BYTES) return;
          try {
            const data: unknown = JSON.parse(message);
            if (!data || typeof data !== 'object' || !requestId(data)) return;
            const url = (data as Record<string, unknown>).url;
            if (typeof url !== 'string' || url.includes('\0') || !options.isDeepLink(url)) return;
            dispatch(url, data, 'windows-handoff');
          } catch {
            options.onFailure('receive');
          }
        });
        return true;
      } catch {
        options.onFailure('listen');
        return false;
      }
    },
    forward(url: string, data: unknown): boolean {
      try {
        const id = requestId(data);
        return id !== null && options.isDeepLink(url) && send(options.native, scope, url, id);
      } catch {
        options.onFailure('send');
        return false;
      }
    },
    close(): void {
      closed = true;
      receipts.clear();
      server?.close();
      server = undefined;
    },
  };
}
