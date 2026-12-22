import type { IpcRenderer } from 'electron';
import { DEVICE_LINK_PUSH, type RemoteControlConsentPrompt } from '../shared/deviceLinkIpc';

export function createRemoteControlConsentSubscriptions(ipc: {
  on(channel: string, listener: Parameters<IpcRenderer['on']>[1]): unknown;
}) {
  const requests = new Set<(request: RemoteControlConsentPrompt) => void>();
  const dismissals = new Set<(requestId: string) => void>();
  const pending = new Map<string, RemoteControlConsentPrompt>();

  ipc.on(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_REQUEST, (_event, request: RemoteControlConsentPrompt) => {
    if (!request || typeof request.requestId !== 'string') return;
    if (requests.size === 0) pending.set(request.requestId, request);
    else requests.forEach(receive => receive(request));
  });
  ipc.on(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED, (_event, requestId: string) => {
    pending.delete(requestId);
    dismissals.forEach(receive => receive(requestId));
  });

  return {
    onRequest(receive: (request: RemoteControlConsentPrompt) => void): () => void {
      requests.add(receive);
      for (const [id, request] of pending) {
        pending.delete(id);
        receive(request);
      }
      return () => { requests.delete(receive); };
    },
    onDismissed(receive: (requestId: string) => void): () => void {
      dismissals.add(receive);
      return () => { dismissals.delete(receive); };
    },
  };
}
