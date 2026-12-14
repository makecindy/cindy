import { ipcMain } from 'electron';
import { getMakerIfReady } from '../maker-host/index.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { getEffectiveAuxiliaryModelChainSnapshot } from '../utility-model/resolveAuxiliaryModelChain.js';
import { MAKER_INVOKE } from './channels.js';
import { createWorkingStatusCore } from './workingStatusCore.js';

export const getWorkingStatusCopy = createWorkingStatusCore({
  getMaker: () => getMakerIfReady(), chain: () => getEffectiveAuxiliaryModelChainSnapshot(),
  generation: () => 0, available: () => true, request: (...args) => requestUtilityText(...args),
});

export function registerWorkingStatusIpc(): void {
  ipcMain.handle(MAKER_INVOKE.WORKING_STATUS, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return getWorkingStatusCopy(raw);
  });
}
