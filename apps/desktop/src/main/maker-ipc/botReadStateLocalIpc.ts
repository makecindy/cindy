import { app, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createBotWindowAccess as createAccess, runBotReadState } from './botReadStateCore.js';
import type { createBotReadStateStorage } from './botReadStateStorage.js';

export const createBotWindowAccess = createAccess<BrowserWindow, IpcMainInvokeEvent, WebContents>;

export function createBotReadStateIpc(
  assertTrustedSender: (event: IpcMainInvokeEvent) => void,
  storage: ReturnType<typeof createBotReadStateStorage>,
) {
  return (event: IpcMainInvokeEvent, input: unknown) =>
    runBotReadState(storage, input, () => assertTrustedSender(event), () => {
      if (input && typeof input === 'object' && 'action' in input && input.action === 'merge'
        && process.env.XDT_PASSIVE_SHARED_USER_DATA === '1' && !app.isPackaged) throwIpcError('PRECONDITION_FAILED', 'Profile is read only');
    });
}
