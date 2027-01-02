import fs from 'node:fs/promises';
import { app, ipcMain } from 'electron';
import { TASK_MIGRATION_LOCAL_CHANNEL, type TaskMigrationView } from '@cindy/device-link';
import { upsertRecentWorkdir } from '../localDb/ipc/recentWorkdirs';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast';
import { getSelfDeviceId, remoteBackgroundInvoke, remoteInvoke } from '../device-link';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop';
import { taskCopyPeerPartLimit, tryUploadPeerAttachment } from '../device-link/filePeer';
import { uploadLocalFile, removeRemote, MAX_MEDIA_BYTES } from '../device-link/mediaTransfer.desktop';
import {
  materializeRemoteAttachment,
  parseRemoteAttachmentRef,
} from '../device-link/remoteAttachment';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { createTaskMigrationWindowHandler } from './windowCore';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop';
import { exportSessionShare } from '../session-share/sessionShareExport';
import {
  commitShareImport,
  inspectShareFile,
  cancelShareDraft,
} from '../session-share/sessionShareImport';
import { getMakerIfReady } from '../maker-host';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService';
import { readDeviceProviderViews } from '../remote-agent/controller/deviceCatalog';
import { readRemotePluginEngines } from '../remote-agent/controller/deviceCatalog.desktop';
import { setTaskMoveRunningProbe } from './moveFence';
import { createDeviceModelCheck } from './moveRouteCore';
import {
  createWorktree,
  getForSession as getWorktreeForSession,
  removeWorktreeForSession,
} from '../worktree/WorktreeManager';
import { createTaskMigrationService } from './serviceCore';

export type { TaskMoveDivider, TaskMoveHost } from './serviceCore';

const migration = createTaskMigrationService({
  fs,
  getPath: name => app.getPath(name),
  upsertRecentWorkdir: (...args) => upsertRecentWorkdir(...args),
  emitSessionCreated: (...args) => emitSessionCreated(...args),
  getSelfDeviceId: () => getSelfDeviceId(),
  remoteInvoke: (...args) => remoteInvoke(...args),
  readDeviceLinkSettings: () => readDeviceLinkSettings(),
  tryUploadPeerAttachment: (...args) => tryUploadPeerAttachment(...args),
  taskCopyPeerPartLimit: (...args) => taskCopyPeerPartLimit(...args),
  uploadLocalFile: (...args) => uploadLocalFile(...args),
  removeRemote: (...args) => removeRemote(...args),
  get maxMediaBytes() { return MAX_MEDIA_BYTES; },
  materializeRemoteAttachment: (...args) => materializeRemoteAttachment(...args),
  parseRemoteAttachmentRef: (...args) => parseRemoteAttachmentRef(...args),
  captureMediaRefCompensationScope: () => captureMediaRefCompensationScope(),
  exportSessionShare: (...args) => exportSessionShare(...args),
  commitShareImport: (...args) => commitShareImport(...args),
  inspectShareFile: (...args) => inspectShareFile(...args),
  cancelShareDraft: (...args) => cancelShareDraft(...args),
  getMakerIfReady: () => getMakerIfReady(),
  getProviderService: () => getDesktopProviderService(),
  deviceOffersModel: createDeviceModelCheck({
    providers: (deviceId, preSend) =>
      readDeviceProviderViews(
        (id, channel, args, options) => remoteBackgroundInvoke(id, channel, args, { ...options, preSend }),
        deviceId,
      ),
    engines: (deviceId, preSend) => readRemotePluginEngines(deviceId, { forAdmission: true, preSend }),
  }),
  createWorktree: (...args) => createWorktree(...args),
  getWorktreeForSession: (...args) => getWorktreeForSession(...args),
  removeWorktreeForSession: (...args) => removeWorktreeForSession(...args),
});
setTaskMoveRunningProbe(migration.isRunning);

export const { setTaskMoveHost, recoverTaskMoveArrivals } = migration;

export function requestTaskMigration(raw: unknown, check?: () => void): Promise<TaskMigrationView> {
  return migration.requestTaskMigration(raw, check);
}

export function registerTaskMigrationIpc(...args: Parameters<typeof migration.configure>) {
  migration.configure(...args);
  ipcMain.handle(TASK_MIGRATION_LOCAL_CHANNEL, createTaskMigrationWindowHandler(assertTrustedAppRendererEvent, migration));
}
