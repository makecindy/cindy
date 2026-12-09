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
      if (active && active.id === id) active.abort.abort();
      return;
    }
    const abort = new AbortController();
    const deadline = openingDeadlines.get(frame!) ?? performance.now() + 5000;
    if (id !== undefined) {
      openingDeadlines.set(frame!, deadline);
      active?.abort.abort();
      active = { id, abort };
    }
    const revoke = () => abort.abort();
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (details.isMainFrame && !details.isSameDocument) revoke();
    };
    const invalidate = () => {
      if (abort.signal.aborted) return;
      revoke();
      if (id && original()) frame!.send(changed, { progress: null, done: false, unavailable: true, seq: Number.MAX_SAFE_INTEGER }, id);
    };
    let openingTimer: ReturnType<typeof setTimeout> | undefined;
    let openingAttachment: AbortSignal | undefined;
    const stopOpening = () => {
      clearTimeout(openingTimer);
      openingTimer = undefined;
      openingAttachment?.removeEventListener('abort', invalidate);
      openingAttachment = undefined;
    };
    let bound: [MigrationScope, string] | undefined;
    const valid: MigrationScopeCheck = (scope, instanceId) => {
      bound = [scope, instanceId];
      const status = current(scope, instanceId);
      if (status !== 'opening') {
        stopOpening();
        return original() && status;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) { invalidate(); return false; }
      if (id && !openingTimer) {
        openingAttachment = config.attachmentSignal?.();
        openingAttachment?.addEventListener('abort', invalidate, { once: true });
        openingTimer = setTimeout(invalidate, Math.ceil(remaining));
      }
      return original();
    };
    const unsubscribe = delegatedHostAuth.subscribe(() => {
      if (!delegatedHostAuth.state || (bound && !valid(...bound))) invalidate();
    });
    const offBoundary = onAppSessionInvalidated(() => { if (bound && !valid(...bound)) invalidate(); });
    sender.once('destroyed', revoke);
    sender.once('render-process-gone', revoke);
    sender.on('did-start-navigation', navigate);
    try {
      if (id === undefined) return await readHostMigration(config, abort.signal, valid);
      await observeHostMigration(config, abort.signal, valid, packet => {
        if (!abort.signal.aborted && original()) frame!.send(changed, packet, id);
      });
    } finally {
      stopOpening();
      unsubscribe();
      offBoundary();
      if (active?.abort === abort) active = undefined;
      sender.removeListener('destroyed', revoke);
      sender.removeListener('render-process-gone', revoke);
      sender.removeListener('did-start-navigation', navigate);
    }
  });
}
