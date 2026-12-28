import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import { archiveRequestSchema, executeArchiveRequest } from '../commands/remoteTaskCommandsCore.js';
import { app, BrowserWindow, ipcMain } from 'electron';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { activeDataOwnerId, ownerGeneration } from '../ownerContext.js';
import { onAppSessionInvalidated } from '../appSessionState.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import {
  getRemoteArchiveProtection,
  onRemoteArchiveProtectionRelaxed,
} from '../device-link/subscriptions.js';
import { getDesktopProtectedComposerDraftSessionKeysSync } from '../maker-ipc/composerDraftSync.js';
import { isResourceUsageWebContentsId } from '../resource-usage-window/registry.js';
import { isRemoteDesktopViewer } from '../remote-desktop-viewer/registry.js';
import { isDeviceTerminalWindow } from '../device-terminal-window/registry.js';
import { isRsbWindowWebContentsId } from '../right-sidebar-window/registry.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import {
  TASK_MANAGEMENT_CHANNEL,
  TASK_MANAGEMENT_CHANGED,
  TASK_ARCHIVE_NOTICE,
  type TaskArchiveProtection,
} from '../../shared/taskManagement.js';
import { mergeRemoteArchiveProtection } from './remoteProtectionCore.js';
import {
  configureTaskArchivePlatform,
  refreshTaskArchiveReadiness,
  requestTaskArchiveCheck,
  taskArchiveEngine,
  updateTaskArchiveSettings,
} from './service.js';
import { taskManagementScope, taskManagementStore } from './store.js';

const log = createLogger('task-management');

let disposeResumeListener: (() => void) | null = null;
let disposeRemoteProtectionListener: (() => void) | null = null;

export function registerTaskManagementIpc(): void {
  const reports = new Map<number, { scope: string; value: TaskArchiveProtection }>();
  const watched = new Set<number>();
  const windows = () => BrowserWindow.getAllWindows().filter(isTrustedAppRendererWindow);
  const broadcast = (channel: string, value: unknown) => {
    for (const window of windows()) window.webContents.send(channel, value);
  };
  configureTaskArchivePlatform({
    canRun: () => app.isPackaged || process.env.XDT_SCHEDULER_PASSIVE !== '1',
    protection() {
      const scope = taskManagementScope();
      const viewed = new Set<string>();
      const drafts = new Set<string>();
      const appWindows = windows().filter((window) => {
        const id = window.webContents.id;
        return (
          !isResourceUsageWebContentsId(id) &&
          !isRemoteDesktopViewer(id) &&
          !isDeviceTerminalWindow(id) &&
          !isRsbWindowWebContentsId(id)
        );
      });
      let ready = appWindows.length > 0;
      for (const window of appWindows) {
        const report = reports.get(window.webContents.id);
        if (report?.scope !== scope) {
          ready = false;
          continue;
        }
        report.value.viewed.forEach((id) => viewed.add(id));
        report.value.drafts.forEach((id) => drafts.add(id));
      }
      return mergeRemoteArchiveProtection(
        { ready, viewed, drafts },
        {
          readRemoteSubscriptionProtection: getRemoteArchiveProtection,
          readHostDraftSessionKeys: getDesktopProtectedComposerDraftSessionKeysSync,
        },
      );
    },
    notice: (value) => broadcast(TASK_ARCHIVE_NOTICE, value),
    settingsChanged: () => broadcast(TASK_MANAGEMENT_CHANGED, { ownerId: activeDataOwnerId() }),
  });
  onAppSessionInvalidated(() => {
    reports.clear();
    taskArchiveEngine.invalidate();
    refreshTaskArchiveReadiness();
  });
  disposeResumeListener?.();
  disposeResumeListener = onPowerMonitorEvent('resume', () => {
    requestTaskArchiveCheck();
  });
  disposeRemoteProtectionListener?.();
  disposeRemoteProtectionListener = onRemoteArchiveProtectionRelaxed(() => {
    requestTaskArchiveCheck(false);
  });
  ipcMain.handle(TASK_MANAGEMENT_CHANNEL, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const parsed = archiveRequestSchema.safeParse(raw);
    if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid task management request');
    const request = parsed.data;
    const scope = taskManagementScope();
    const frame = event.senderFrame;
    const assertOperation = () => {
      if (scope !== taskManagementScope() || event.senderFrame !== frame)
        throwIpcError('PRECONDITION_FAILED', 'Task owner changed');
      assertTrustedAppRendererEvent(event);
    };
    const stamp =
      'owner' in request ? request.owner : request.operation === 'protect' ? request.value : null;
    if (
      stamp &&
      (stamp.ownerId !== activeDataOwnerId() || stamp.ownerGeneration !== ownerGeneration())
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Task owner changed');
    }
    try {
      return await executeArchiveRequest(request, assertOperation, {
        read: taskManagementStore.read,
        preview: taskArchiveEngine.preview,
        undo: taskArchiveEngine.undo,
        settings: updateTaskArchiveSettings,
        changed: () => broadcast(TASK_MANAGEMENT_CHANGED, { ownerId: activeDataOwnerId() }),
        protect(value) {
          const id = event.sender.id;
          if (!watched.has(id)) {
            watched.add(id);
            onceWebContentsEvent(event.sender, 'destroyed', () => {
              reports.delete(id);
              watched.delete(id);
              refreshTaskArchiveReadiness();
            });
            event.sender.on('did-start-loading', () => {
              reports.delete(id);
              refreshTaskArchiveReadiness();
            });
          }
          assertOperation();
          reports.set(id, { scope, value });
          refreshTaskArchiveReadiness();
        },
      });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'PRECONDITION_FAILED' || code === 'INVALID_PARAMS') throw error;
      log.warn('Task management request failed', { operation: request.operation });
      throwIpcError('INTERNAL', 'Task management is temporarily unavailable');
    }
  });
}
