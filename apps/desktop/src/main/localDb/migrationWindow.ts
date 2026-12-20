import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL as changed } from '../../shared/localDbMigration.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { delegatedHostAuth } from '../delegatedHostAuth.js';
import { onAppSessionInvalidated } from '../appSessionState.js';
import { observeHostMigration, readHostMigration, type MigrationScope, type MigrationConfig, type MigrationScopeCheck } from './hostMigrationProgress.js';

export function registerMigrationWindow(ipc: Pick<IpcMain, 'handle'>, config: MigrationConfig,
  window: () => BrowserWindow | null, current: MigrationScopeCheck,
  trusted: (event: IpcMainInvokeEvent) => void) {
  let active: { id: string; abort: AbortController } | undefined;
  const openingDeadlines = new WeakMap<Electron.WebFrameMain, number>();
  ipc.handle(route.desktopChannel, async (event, id?: string, stop?: boolean) => {
    trusted(event);
    const { sender, senderFrame: frame } = event;
    const original = () => !!frame && !frame.detached && !sender.isDestroyed()
      && sender === window()?.webContents && sender.mainFrame === frame;
    if (!original()) throw createIpcError('PERMISSION_DENIED', 'Startup progress requires the main window');
    if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw createIpcError('INVALID_PARAMS', 'Invalid subscription');
    if (stop) {
      if (active && active.id === id) {
        active.abort.abort();
        openingDeadlines.delete(frame!);
      }
      return;
    }
    const abort = new AbortController();
    const attachment = config.attachmentSignal?.();
    let deadline = openingDeadlines.get(frame!) ?? performance.now() + 5000;
    let openingResolved = deadline === Number.POSITIVE_INFINITY;
    openingDeadlines.set(frame!, deadline);
    if (id !== undefined) {
      active?.abort.abort();
      active = { id, abort };
    }
    const revoke = () => abort.abort();
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (details.isMainFrame && !details.isSameDocument) {
        openingDeadlines.delete(frame!);
        revoke();
      }
    };
    const invalidate = () => {
      if (abort.signal.aborted) return;
      openingDeadlines.delete(frame!);
      stopOpening();
      revoke();
      if (id && original()) frame!.send(changed, { progress: null, done: false, unavailable: true, seq: Number.MAX_SAFE_INTEGER }, id);
    };
    let openingTimer: ReturnType<typeof setTimeout> | undefined;
    let openingAttachment: AbortSignal | undefined;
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
      openingDeadlines.set(frame!, deadline);
      clearOpeningTimer();
    };
    let bound: [MigrationScope, string] | undefined;
    const valid: MigrationScopeCheck = (scope, instanceId) => {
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
    const offBoundary = onAppSessionInvalidated(() => { if (bound && !valid(...bound)) invalidate(); });
    let dispose: (() => void) | undefined;
    try {
      dispose = subscribeWebContentsEvents(sender,
        ['destroyed', revoke, 'once'],
        ['render-process-gone', revoke, 'once'],
        ['did-start-navigation', navigate],
      );
      if (id === undefined) return await readHostMigration(config, abort.signal, valid).then(snapshot => {
        if (bound && !valid(...bound)) invalidate();
        abort.signal.throwIfAborted();
        if (snapshot) markOpeningResolved();
        else openingDeadlines.delete(frame!);
        return snapshot;
      });
      await observeHostMigration(config, abort.signal, valid, packet => {
        if (!abort.signal.aborted && original()) {
          if (packet.progress) markOpeningResolved();
          else if (packet.done || packet.unavailable) {
            stopOpening();
            openingDeadlines.delete(frame!);
          }
          frame!.send(changed, packet, id);
        }
      });
    } finally {
      stopOpening();
      unsubscribe();
      offBoundary();
      if (active?.abort === abort) active = undefined;
      dispose?.();
    }
  });
}
