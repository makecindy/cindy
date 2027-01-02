import { BrowserWindow, dialog } from 'electron';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { installCardMailAttachmentPickerWindow } from './cardMailAttachmentWindowCore.js';

export function installCardMailAttachmentPickerDialog(): void {
  installCardMailAttachmentPickerWindow({
    window(event) {
      assertTrustedAppRendererEvent(event);
      return BrowserWindow.fromWebContents(event.sender);
    },
    owner() {
      const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
      return dataOwnerId && !isAppSessionBoundaryPending()
        ? JSON.stringify([dataOwnerId, ownerGeneration])
        : null;
    },
    get dialog() {
      return dialog;
    },
  });
}
