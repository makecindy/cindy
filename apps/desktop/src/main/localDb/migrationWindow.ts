import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL as changed } from '../../shared/localDbMigration.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { delegatedHostAuth } from '../delegatedHostAuth.js';
import { onAppSessionInvalidated } from '../appSessionState.js';
import { observeHostMigration, readHostMigration, type MigrationScope, type MigrationConfig } from './hostMigrationProgress.js';

export function registerMigrationWindow(ipc: Pick<IpcMain, 'handle'>, config: MigrationConfig,
  window: () => BrowserWindow | null, current: (scope: MigrationScope) => boolean,
  trusted: (event: IpcMainInvokeEvent) => void) {
  let active: { id: string; abort: AbortController } | undefined;
  ipc.handle(route.desktopChannel, async (event, id?: string, stop?: boolean) => {
    trusted(event);
    const { sender, senderFrame: frame } = event;
    const original = () => !!frame && !frame.detached && !sender.isDestroyed()
      && sender === window()?.webContents && sender.mainFrame === frame;
    if (!original()) throw createIpcError('PERMISSION_DENIED', 'Startup progress requires the main window');
    let bound: MigrationScope | undefined;
    const valid = (scope: MigrationScope) => { bound = scope; return original() && current(scope); };
    if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw createIpcError('INVALID_PARAMS', 'Invalid subscription');
    if (stop) {
      if (active && active.id === id) active.abort.abort();
      return;
    }
    const abort = new AbortController();
    if (id !== undefined) {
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
    const unsubscribe = delegatedHostAuth.subscribe(() => {
      if (!delegatedHostAuth.state || (bound && !current(bound))) invalidate();
    });
    const offBoundary = onAppSessionInvalidated(() => { if (bound && !current(bound)) invalidate(); });
    sender.once('destroyed', revoke);
    sender.once('render-process-gone', revoke);
    sender.on('did-start-navigation', navigate);
    try {
      if (id === undefined) return await readHostMigration(config, AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]), valid);
      await observeHostMigration(config, abort.signal, valid, packet => {
        if (!abort.signal.aborted && original()) frame!.send(changed, packet, id);
      });
    } finally {
      unsubscribe();
      offBoundary();
      if (active?.abort === abort) active = undefined;
      sender.removeListener('destroyed', revoke);
      sender.removeListener('render-process-gone', revoke);
      sender.removeListener('did-start-navigation', navigate);
    }
  });
}
