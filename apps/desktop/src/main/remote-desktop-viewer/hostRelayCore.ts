import type { WebContents } from 'electron';
import type { InvokeResultPayload } from '@cindy/device-link';
import { VIEWER_RELAY_IPC } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';

export type ViewerRelay = (sender: WebContents, peer: string, request: unknown, check: () => void, cancel?: AbortSignal) => Promise<InvokeResultPayload>;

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
    const result = await proxy.invoke(VIEWER_RELAY_IPC, [peer, request], origin);
    originalDocument();
    if (!request || typeof request !== 'object' || !('op' in request) || request.op !== 'start') {
      check();
      cancel?.throwIfAborted();
    }
    if (!result || typeof result !== 'object' || !('ok' in result) || typeof result.ok !== 'boolean')
      throw new Error('DESKTOP_STOPPED');
    return result as InvokeResultPayload;
  };
}
