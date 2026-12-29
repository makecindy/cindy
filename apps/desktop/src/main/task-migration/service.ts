import fs from 'node:fs/promises';
import { getBotRemoteSettingsSource } from '../localDb/ipc/bots.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { readBotLinkedProjects } from '../maker-ipc/botLinkedProjectStoreCore.js';
import { listCustomMcpNamesForSetup } from '../maker-host/custom-mcp-store.desktop.js';
import { historyModelLabel } from '../session-share/projectReplay.pure.js';
import { t } from '../i18n.desktop.js';
import { confirmInWindow, isMainConfirmationHostWindow } from '../mainConfirmation.js';
import { app, ipcMain, dialog, BrowserWindow, shell } from 'electron';
import { TASK_MIGRATION_LOCAL_CHANNEL, type TaskMigrationView } from '@cindy/device-link';
import { upsertRecentWorkdir } from '../localDb/ipc/recentWorkdirs';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast';
import { getDeviceLinkPeerLinks, getSelfDeviceId, remoteInvoke } from '../device-link';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop';
import { taskCopyPeerPartLimit, tryUploadPeerAttachment } from '../device-link/filePeer';
import { uploadLocalFile, removeRemote, MAX_MEDIA_BYTES } from '../device-link/mediaTransfer.desktop';
import { materializeRemoteAttachment, parseRemoteAttachmentRef } from '../device-link/remoteAttachment';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { createTaskMigrationWindowHandler } from './windowCore';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop';
import { exportSessionShare } from '../session-share/sessionShareExport';
import { commitShareImport, inspectShareFile, cancelShareDraft } from '../session-share/sessionShareImport';
import { getMakerIfReady } from '../maker-host';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService';
import { setTaskMoveRunningProbe } from './moveFence';
import {
  createWorktree,
  getForSession as getWorktreeForSession,
  removeWorktreeForSession,
} from '../worktree/WorktreeManager';
import { handlePeerAttachment, takePeerAttachment, discardPeerAttachment } from '../device-link/peerAttachmentStore.js';
import { projectTransferPath } from '../../shared/setupMigration.js';
import { deviceAccessGeneration, remoteControlAccessGeneration } from '../device-link/remoteControlAccess.js';
import { createTaskMigrationService } from './serviceCore';
import { projectApproval } from './projectApprovalCore.js';

export type { TaskMoveDivider, TaskMoveHost } from './serviceCore';

const migration = createTaskMigrationService({
  fs,
  projectCopy: {
    pull: {
      store: handlePeerAttachment,
      path: (device) => projectTransferPath(getDeviceLinkPeerLinks(), device),
      access: (device) => [remoteControlAccessGeneration(), deviceAccessGeneration(device)].join(':'),
    },
    async companion(botId, check) {
      check();
      const settings = await getBotRemoteSettingsSource(botId);
      check();
      if (settings.source.status !== 'active') throw new Error('MIGRATION_UNSUPPORTED');
      const ids = [...new Set(settings.connections)];
      const [links, servers] = await Promise.all([
        readBotLinkedProjects(ownerScopedUserDataPath(), botId),
        listCustomMcpNamesForSetup(ids.slice(0, 50)),
      ]);
      check();
      return {
        links, workspace: !!settings.projectMode, connectionCount: ids.length,
        models: [...new Set(settings.modelChain.map(route => historyModelLabel(route.model))
          .filter((model): model is string => !!model))].slice(0, 8),
        mcp: servers.map(server => server.name.trim()).filter(name =>
          !!name && name.length <= 128 && !/[\u0000-\u001f\u007f]/.test(name)),
      };
    },
    take: takePeerAttachment,
    discard: discardPeerAttachment,
    async approve(peer, selection) {
      return confirmInWindow(BrowserWindow.getAllWindows().find(isMainConfirmationHostWindow), {
        ...projectApproval(peer, selection, t),
        cancelText: t('setupMigration.transfer.prompt.deny'),
        confirmText: t('setupMigration.projects.allowPreview'),
        confirmVariant: 'destructive',
        bringToFront: true,
        timeoutMs: 120000,
      });
    },
    async confirmMove(peer, root) {
      return confirmInWindow(BrowserWindow.getAllWindows().find(isMainConfirmationHostWindow), {
        title: t('setupMigration.projects.moveTitle'),
        message: t('setupMigration.projects.moveConfirm'),
        detail: [peer, root].join('\n'),
        cancelText: t('setupMigration.projects.keepFiles'),
        confirmText: t('setupMigration.projects.trash'),
        confirmVariant: 'destructive',
        bringToFront: true,
        timeoutMs: 120000,
      });
    },
    trashProject: root => shell.trashItem(root),
    async destination(name) {
      const result = await dialog.showOpenDialog({
        title: t('setupMigration.projects.folder') + ' · ' + name,
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
  },
  getPath: (name) => app.getPath(name),
  upsertRecentWorkdir: (...args) => upsertRecentWorkdir(...args),
  emitSessionCreated: (...args) => emitSessionCreated(...args),
  getSelfDeviceId: () => getSelfDeviceId(),
  remoteInvoke: (...args) => remoteInvoke(...args),
  readDeviceLinkSettings: () => readDeviceLinkSettings(),
  tryUploadPeerAttachment: (...args) => tryUploadPeerAttachment(...args),
  taskCopyPeerPartLimit: (...args) => taskCopyPeerPartLimit(...args),
  uploadLocalFile: (...args) => uploadLocalFile(...args),
  removeRemote: (...args) => removeRemote(...args),
  get maxMediaBytes() {
    return MAX_MEDIA_BYTES;
  },
  materializeRemoteAttachment: (...args) => materializeRemoteAttachment(...args),
  parseRemoteAttachmentRef: (...args) => parseRemoteAttachmentRef(...args),
  captureMediaRefCompensationScope: () => captureMediaRefCompensationScope(),
  exportSessionShare: (...args) => exportSessionShare(...args),
  commitShareImport: (...args) => commitShareImport(...args),
  inspectShareFile: (...args) => inspectShareFile(...args),
  cancelShareDraft: (...args) => cancelShareDraft(...args),
  getMakerIfReady: () => getMakerIfReady(),
  getProviderService: () => getDesktopProviderService(),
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
  ipcMain.handle(
    TASK_MIGRATION_LOCAL_CHANNEL,
    createTaskMigrationWindowHandler(assertTrustedAppRendererEvent, migration),
  );
}
