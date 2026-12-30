import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { HOST_DB_SLIMMING_STARTUP_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import {
  DB_SLIMMING_STARTUP_PROGRESS_CHANGED_CHANNEL as changed,
  type DbSlimmingStartupCancelResult,
  type DbSlimmingStartupProgress,
} from '../../shared/localDbMaintenance.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { onAppSessionInvalidated } from '../appSessionState.js';
import { delegatedHostAuth } from '../delegatedHostAuth.js';
import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import type { MigrationConfig } from './hostMigrationProgress.js';
import {
  cancelHostDbSlimmingStartup,
  observeHostDbSlimmingStartup,
  readHostDbSlimmingStartup,
  type DbSlimmingStartupScope,
  type DbSlimmingStartupScopeCheck,
} from './hostDbSlimmingStartupCore.js';

function watchWindowLifetime(
  sender: Electron.WebContents,
  onRevoke: () => void,
  onAuthChange: () => void,
  onBoundary: () => void,
) {
  const unsubscribe = delegatedHostAuth.subscribe(onAuthChange);
  const offBoundary = onAppSessionInvalidated(onBoundary);
  const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (details.isMainFrame && !details.isSameDocument) onRevoke();
  };
  const dispose = subscribeWebContentsEvents(
    sender,
    ['destroyed', onRevoke, 'once'],
    ['render-process-gone', onRevoke, 'once'],
    ['did-start-navigation', navigate],
  );
  return () => {
    unsubscribe();
    offBoundary();
    dispose();
  };
}

export interface DbSlimmingStartupWindow {
  cancel(event: IpcMainInvokeEvent, fallback: () => Promise<unknown>): Promise<unknown>;
}

export function registerDbSlimmingStartupWindow(
  ipc: Pick<IpcMain, 'handle'>,
  config: MigrationConfig,
  window: () => BrowserWindow | null,
  current: DbSlimmingStartupScopeCheck,
  trusted: (event: IpcMainInvokeEvent) => void,
): DbSlimmingStartupWindow {
  let activeObserver: AbortController | undefined;
  let shown: { sender: Electron.WebContents; progress: DbSlimmingStartupProgress | null } | undefined;

  const show = (sender: Electron.WebContents, progress: DbSlimmingStartupProgress | null) => {
    shown = { sender, progress };
  };
  const originalOf = (event: IpcMainInvokeEvent) => {
    const { sender, senderFrame: frame } = event;
    return () =>
      !!frame
      && !frame.detached
      && !sender.isDestroyed()
      && sender === window()?.webContents
      && sender.mainFrame === frame;
  };
  const scopeCheck = (original: () => boolean, attachment: AbortSignal | undefined) =>
    (scope: DbSlimmingStartupScope, instanceId: string): boolean => {
      const status = current(scope, instanceId);
      if (typeof status === 'boolean') return status && original();
      return !status.aborted && status === attachment && status === config.attachmentSignal?.() && original();
    };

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
    let bound: [DbSlimmingStartupScope, string] | undefined;

    const clearOpeningTimer = () => { clearTimeout(openingTimer); openingTimer = undefined; };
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
      show(sender, null);
      if (original()) frame.send(changed, null);
    };
    const valid: DbSlimmingStartupScopeCheck = (scope, instanceId) => {
      if (abort.signal.aborted) return false;
      bound = [scope, instanceId];
      const status = current(scope, instanceId);
      if (typeof status === 'boolean') {
        stopOpening();
        if (!status) { invalidate(); return false; }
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
      if (!openingResolved && !openingTimer) openingTimer = setTimeout(invalidate, Math.ceil(remaining));
      if (!original()) return false;
      markOpeningResolved();
      return true;
    };
    const stopWatching = watchWindowLifetime(
      sender,
      () => abort.abort(),
      () => { if (!delegatedHostAuth.state || (bound && !valid(...bound))) invalidate(); },
      () => { if (bound && !valid(...bound)) invalidate(); },
    );

    void observeHostDbSlimmingStartup(config, abort.signal, valid, packet => {
      if (abort.signal.aborted || !original()) return;
      if (packet.progress) markOpeningResolved();
      else if (packet.done || packet.unavailable) stopOpening();
      const progress = packet.done || packet.unavailable ? null : packet.progress;
      show(sender, progress);
      frame.send(changed, progress);
    }).catch(() => undefined).finally(() => {
      stopOpening();
      stopWatching();
      if (activeObserver === abort) {
        activeObserver = undefined;
        if (shown?.sender === sender) show(sender, null);
      }
    });
  }

  ipc.handle(route.desktopChannel, async (event): Promise<DbSlimmingStartupProgress | null> => {
    trusted(event);
    const { sender, senderFrame: frame } = event;
    const original = originalOf(event);
    if (!original()) throw createIpcError('PERMISSION_DENIED', 'Startup progress requires the main window');
    const abort = new AbortController();
    const attachment = config.attachmentSignal?.();
    let bound: [DbSlimmingStartupScope, string] | undefined;
    const revoke = () => abort.abort();
    const check = scopeCheck(original, attachment);
    const valid: DbSlimmingStartupScopeCheck = (scope, instanceId) => {
      if (abort.signal.aborted) return false;
      bound = [scope, instanceId];
      return check(scope, instanceId);
    };
    const stopWatching = watchWindowLifetime(
      sender,
      revoke,
      () => { if (!delegatedHostAuth.state || (bound && !valid(...bound))) revoke(); },
      () => { if (bound && !valid(...bound)) revoke(); },
    );
    try {
      const snapshot = await readHostDbSlimmingStartup(config, abort.signal, valid);
      if (bound && !valid(...bound)) revoke();
      abort.signal.throwIfAborted();
      show(sender, snapshot);
      if (bound && original()) startObserver(sender, frame!, original);
      return snapshot;
    } catch (error) {
      if (abort.signal.aborted) throw error;
      return null;
    } finally {
      stopWatching();
    }
  });

  return {
    async cancel(event, fallback) {
      trusted(event);
      const original = originalOf(event);
      const progress = shown?.sender === event.sender ? shown.progress : null;
      if (!progress) return fallback();
      if (!original()) throw createIpcError('PERMISSION_DENIED', 'Startup cleanup cancel requires the main window');
      if (!progress.cancellable) return { cancelled: false } satisfies DbSlimmingStartupCancelResult;
      const outcome = await cancelHostDbSlimmingStartup(
        config,
        AbortSignal.timeout(30_000),
        scopeCheck(original, config.attachmentSignal?.()),
        progress.requestId,
      );
      return { cancelled: outcome === 'cancelled' } satisfies DbSlimmingStartupCancelResult;
    },
  };
}
