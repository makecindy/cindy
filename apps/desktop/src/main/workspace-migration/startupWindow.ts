import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { HOST_WORKSPACE_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import {
  WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL as changed,
  type WorkspaceMigrationStartupProgress,
} from '../../shared/workspaceMigration.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { onAppSessionInvalidated } from '../appSessionState.js';
import { delegatedHostAuth } from '../delegatedHostAuth.js';
import type { MigrationConfig } from '../localDb/hostMigrationProgress.js';
import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import {
  observeHostWorkspaceMigration,
  readHostWorkspaceMigration,
  type WorkspaceMigrationScope,
  type WorkspaceMigrationScopeCheck,
} from './hostStartupProgressCore.js';

export function registerWorkspaceMigrationWindow(
  ipc: Pick<IpcMain, 'handle'>,
  config: MigrationConfig,
  window: () => BrowserWindow | null,
  current: WorkspaceMigrationScopeCheck,
  trusted: (event: IpcMainInvokeEvent) => void,
) {
  let activeObserver: AbortController | undefined;

  function startObserver(
    sender: Electron.WebContents,
    frame: Electron.WebFrameMain,
    original: () => boolean,
  ) {
    activeObserver?.abort();
    const abort = new AbortController();
    activeObserver = abort;
    const attachment = config.attachmentSignal?.();
    let deadline = performance.now() + 5000;
    let openingResolved = false;
    let openingTimer: ReturnType<typeof setTimeout> | undefined;
    let openingAttachment: AbortSignal | undefined;
    let bound: [WorkspaceMigrationScope, string] | undefined;

    const clearOpeningTimer = () => {
      clearTimeout(openingTimer);
      openingTimer = undefined;
    };
    const stopOpening = () => {
      clearOpeningTimer();
      openingAttachment?.removeEventListener('abort', invalidate);
      openingAttachment = undefined;
    };
    const markOpeningResolved = () => {
      openingResolved = true;
      deadline = Number.POSITIVE_INFINITY;
      clearOpeningTimer();
    };
    const invalidate = () => {
      if (abort.signal.aborted) return;
      stopOpening();
      abort.abort();
      if (original()) frame.send(changed, null);
    };
    const revoke = () => abort.abort();
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (details.isMainFrame && !details.isSameDocument) revoke();
    };
    const valid: WorkspaceMigrationScopeCheck = (scope, instanceId) => {
      if (abort.signal.aborted) return false;
      bound = [scope, instanceId];
      const status = current(scope, instanceId);
      if (typeof status === 'boolean') {
        stopOpening();
        if (!status) {
          invalidate();
          return false;
        }
        if (!original()) return false;
        markOpeningResolved();
        return true;
      }
      const remaining = deadline - performance.now();
      if ((!openingResolved && remaining <= 0) || status.aborted || status !== attachment || status !== config.attachmentSignal?.()) {
        invalidate();
        return false;
      }
      if (!openingAttachment) {
        openingAttachment = status;
        openingAttachment.addEventListener('abort', invalidate, { once: true });
      }
      if (!openingResolved && !openingTimer) {
        openingTimer = setTimeout(invalidate, Math.ceil(remaining));
      }
      if (!original()) return false;
      markOpeningResolved();
      return true;
    };

    const unsubscribe = delegatedHostAuth.subscribe(() => {
      if (!delegatedHostAuth.state || (bound && !valid(...bound))) invalidate();
    });
    const offBoundary = onAppSessionInvalidated(() => {
      if (bound && !valid(...bound)) invalidate();
    });
    const dispose = subscribeWebContentsEvents(
      sender,
      ['destroyed', revoke, 'once'],
      ['render-process-gone', revoke, 'once'],
      ['did-start-navigation', navigate],
    );

    void observeHostWorkspaceMigration(config, abort.signal, valid, packet => {
      if (abort.signal.aborted || !original()) return;
      if (packet.progress) markOpeningResolved();
      else if (packet.done || packet.unavailable) stopOpening();
      frame.send(changed, packet.done || packet.unavailable ? null : packet.progress);
    }).catch(() => undefined).finally(() => {
      stopOpening();
      unsubscribe();
      offBoundary();
      dispose();
      if (activeObserver === abort) activeObserver = undefined;
    });
  }

  ipc.handle(route.desktopChannel, async (event): Promise<WorkspaceMigrationStartupProgress | null> => {
    trusted(event);
    const { sender, senderFrame: frame } = event;
    const original = () =>
      !!frame
      && !frame.detached
      && !sender.isDestroyed()
      && sender === window()?.webContents
      && sender.mainFrame === frame;
    if (!original()) throw createIpcError('PERMISSION_DENIED', 'Startup progress requires the main window');
    const abort = new AbortController();
    const attachment = config.attachmentSignal?.();
    let bound: [WorkspaceMigrationScope, string] | undefined;
    const revoke = () => abort.abort();
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (details.isMainFrame && !details.isSameDocument) revoke();
    };
    const valid: WorkspaceMigrationScopeCheck = (scope, instanceId) => {
      if (abort.signal.aborted) return false;
      bound = [scope, instanceId];
      const status = current(scope, instanceId);
      if (typeof status === 'boolean') return status && original();
      return !status.aborted && status === attachment && status === config.attachmentSignal?.() && original();
    };
    const unsubscribe = delegatedHostAuth.subscribe(() => {
      if (!delegatedHostAuth.state || (bound && !valid(...bound))) revoke();
    });
    const offBoundary = onAppSessionInvalidated(() => {
      if (bound && !valid(...bound)) revoke();
    });
    const dispose = subscribeWebContentsEvents(
      sender,
      ['destroyed', revoke, 'once'],
      ['render-process-gone', revoke, 'once'],
      ['did-start-navigation', navigate],
    );
    try {
      const snapshot = await readHostWorkspaceMigration(config, abort.signal, valid);
      if (bound && !valid(...bound)) revoke();
      abort.signal.throwIfAborted();
      if (bound && original()) startObserver(sender, frame!, original);
      return snapshot;
    } catch (error) {
      if (abort.signal.aborted) throw error;
      return null;
    } finally {
      unsubscribe();
      offBoundary();
      dispose();
    }
  });
}
