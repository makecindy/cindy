import { ipcRenderer } from 'electron';
import {
  UNSENT_WORK_ANSWER_CHANNEL,
  UNSENT_WORK_READY_CHANNEL,
  UNSENT_WORK_REQUEST_CHANNEL,
  type UnsentWorkApi,
} from '../shared/unsentWork';

export function createUnsentWorkBridge(): UnsentWorkApi {
  return {
    onRequest(listener) {
      const receive = (_event: Electron.IpcRendererEvent, request: { requestId?: unknown }) => {
        if (typeof request?.requestId === 'string') listener(request.requestId);
      };
      ipcRenderer.on(UNSENT_WORK_REQUEST_CHANNEL, receive);
      return () => { ipcRenderer.removeListener(UNSENT_WORK_REQUEST_CHANNEL, receive); };
    },
    answer: (requestId, kinds) => ipcRenderer.invoke(UNSENT_WORK_ANSWER_CHANNEL, requestId, kinds),
    notifyReady: (ready) => { ipcRenderer.send(UNSENT_WORK_READY_CHANNEL, ready); },
  };
}
