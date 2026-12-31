import type { WebContents } from 'electron';
import type { InvokeResultPayload } from '@cindy/device-link';
import { VIEWER_RELAY_IPC } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';

export type ViewerRelay = (sender: WebContents, peer: string, request: unknown, check: () => void, cancel?: AbortSignal) => Promise<InvokeResultPayload>;

async function waitForMedia(reply: Promise<unknown>, cancel: AbortSignal) {
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(cancel.reason);
    cancel.addEventListener('abort', abort, { once: true });
    if (cancel.aborted) abort();
  });
  try {
    return await Promise.race([reply, stopped]);
  } finally {
    cancel.removeEventListener('abort', abort);
  }
}

export function createViewerRelay(
  getProxy: () => Pick<HostIpcProxy, 'invoke'> | undefined,
  document: (sender: WebContents) => { id: string; signal: AbortSignal } | undefined,
): ViewerRelay {
  return async (sender, peer, request, check, cancel) => {
    const proxy = getProxy();
    const origin = document(sender);
    if (!proxy || !origin) throw new Error('DESKTOP_STOPPED');
    const originalDocument = () => {
      origin.signal.throwIfAborted();
      if (sender.isDestroyed() || proxy !== getProxy() || document(sender)?.signal !== origin.signal)
        throw new Error('DESKTOP_STOPPED');
    };
    check();
    cancel?.throwIfAborted();
    originalDocument();
    const reply = proxy.invoke(VIEWER_RELAY_IPC, [peer, request], origin);
    const start = request && typeof request === 'object' && 'op' in request && request.op === 'start';
    const result = await (cancel && !start ? waitForMedia(reply, cancel) : reply);
    originalDocument();
    if (!start) {
      check();
      cancel?.throwIfAborted();
    }
    if (!result || typeof result !== 'object' || !('ok' in result) || typeof result.ok !== 'boolean')
      throw new Error('DESKTOP_STOPPED');
    return result as InvokeResultPayload;
  };
}
