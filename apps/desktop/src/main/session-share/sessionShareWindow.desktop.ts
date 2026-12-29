import { BrowserWindow, dialog } from 'electron';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { installSessionShareWindow } from './sessionShareWindowCore.js';

export function installSessionShareImportWindow() {
  installSessionShareWindow({
    window(event) {
      assertTrustedAppRendererEvent(event);
      return BrowserWindow.fromWebContents(event.sender);
    },
    owner() {
      const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
      return dataOwnerId && !isAppSessionBoundaryPending() ? JSON.stringify([dataOwnerId, ownerGeneration]) : null;
    },
    get dialog() { return dialog; },
    fileTypeName: `${BRAND_NAME} Session Share`,
  });
}
