import type { IpcMain } from 'electron';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import type { OrcaPeerCollabSettingsService } from '../maker-host/orcaPeerCollabSettingsCore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { OrcaPeerCollabHub } from './orcaPeerCollabHub.js';
import { createOrcaPeerCollabIpcCore } from './orcaPeerCollabIpcCore.js';

export function registerOrcaPeerCollabIpc(
  ipcMain: IpcMain,
  options: {
    getHub: () => OrcaPeerCollabHub | null;
    getSettingsService: () => OrcaPeerCollabSettingsService;
  },
): void {
  const core = createOrcaPeerCollabIpcCore(options);
  const createWriteBoundaryGuard = () => {
    const capturedHub = options.getHub();
    return () => {
      if (isAppSessionBoundaryPending() || options.getHub() !== capturedHub) {
        throwIpcError('PRECONDITION_FAILED', 'App session is switching; retry after the owner boundary settles.');
      }
    };
  };
  ipcMain.handle('maker:orca-peer-collab:get-settings', (event) => {
    assertTrustedAppRendererEvent(event);
    return core.getSettings();
  });
  ipcMain.handle('maker:orca-peer-collab:set-settings', (event, raw) => {
    assertTrustedAppRendererEvent(event);
    return core.setSettings(raw, createWriteBoundaryGuard());
  });
  ipcMain.handle('maker:orca-peer-collab:get-board-snapshot', (event, raw) => {
    assertTrustedAppRendererEvent(event);
    return core.getBoardSnapshot(raw);
  });
  ipcMain.handle('maker:orca-peer-collab:sync-board-delta', (event, raw) => {
    assertTrustedAppRendererEvent(event);
    return core.syncBoardDelta(raw);
  });
  ipcMain.handle('maker:orca-peer-collab:get-board-live-queue', (event, raw) => {
    assertTrustedAppRendererEvent(event);
    return core.getBoardLiveQueue(raw);
  });
  ipcMain.handle('maker:orca-peer-collab:get-message-detail', (event, raw) => {
    assertTrustedAppRendererEvent(event);
    return core.getMessageDetail(raw);
  });
  ipcMain.handle('maker:orca-peer-collab:list-pending-reviews', (event, raw) => {
    assertTrustedAppRendererEvent(event);
    return core.listPendingReviews(raw);
  });
  ipcMain.handle('maker:orca-peer-collab:set-team-links', (event, raw) => {
    assertTrustedAppRendererEvent(event);
    return core.setTeamLinks(raw, createWriteBoundaryGuard());
  });
}
