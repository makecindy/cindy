import type { BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';
import type { RemoteFileBrowserManager } from './remote.js';
import type { FileTreeEvent } from './watcher.js';

const log = createLogger('file-browser/remote-watch');

const WATCH_CONSUMER_ID = 'desktop-tree';

interface RegistryEntry {
  hostId: string;
  workdir: string;
  offEvent: () => void;
  offReconnect: () => void;
  offClosed: () => void;
}

export class RemoteWatchRegistry {
  private readonly mgr: RemoteFileBrowserManager;
  private readonly entries = new Map<string, RegistryEntry>();

  constructor(mgr: RemoteFileBrowserManager) {
    this.mgr = mgr;
  }

  private key(windowId: number, hostId: string, workdir: string): string {
    return `${windowId}::${hostId}::${workdir}`;
  }

  async start(
    window: BrowserWindow,
    hostId: string,
    workdir: string,
    opts: { hideMetaFiles?: boolean; showIgnoredDirs?: boolean },
    onEvent: (event: FileTreeEvent) => void,
  ): Promise<void> {
    const k = this.key(window.id, hostId, workdir);
    if (this.entries.has(k)) return;

    const watchOpts = {
      workdir,
      hideMetaFiles: opts.hideMetaFiles ?? true,
      showIgnoredDirs: opts.showIgnoredDirs === true,
      consumerId: WATCH_CONSUMER_ID,
    };

    const offEvent = this.mgr.onHostEvent(hostId, (evt) => {
      if (evt.event !== 'fileTree') return;
      const data = evt.data as FileTreeEvent;
      if (data.workdir !== workdir) return;
      if (window.isDestroyed()) return;
      onEvent(data);
    });
    const offReconnect = this.mgr.onHostConnected(hostId, () => {
      void this.mgr
        .request(hostId, 'watchStart', watchOpts)
        .catch((err) => log.warn('watch replay failed', { hostId, workdir, error: String(err) }));
    });
    const windowId = window.id;
    const onClosed = () => {
      void this.stop(windowId, hostId, workdir);
    };
    const entry: RegistryEntry = {
      hostId,
      workdir,
      offEvent,
      offReconnect,
      offClosed: () => window.removeListener('closed', onClosed),
    };
    this.entries.set(k, entry);

    window.once('closed', onClosed);

    try {
      await this.mgr.request(hostId, 'watchStart', watchOpts);
      log.info('remote watch started', { hostId, workdir, windowId: window.id });
    } catch (err) {
      if (this.entries.get(k) === entry) {
        this.entries.delete(k);
        entry.offClosed();
      }
      offEvent();
      offReconnect();
      const stillLocal = [...this.entries.values()].some(
        (e) => e.hostId === hostId && e.workdir === workdir,
      );
      if (!stillLocal) {
        void this.mgr
          .request(hostId, 'watchStop', { workdir, consumerId: WATCH_CONSUMER_ID })
          .catch(() => undefined);
      }
      throw err;
    }
  }

  async stop(windowId: number, hostId: string, workdir: string): Promise<void> {
    const k = this.key(windowId, hostId, workdir);
    const entry = this.entries.get(k);
    if (!entry) return;
    this.entries.delete(k);
    entry.offClosed();
    entry.offEvent();
    entry.offReconnect();
    const stillWatching = [...this.entries.values()].some(
      (e) => e.hostId === hostId && e.workdir === workdir,
    );
    if (!stillWatching) {
      await this.mgr
        .request(hostId, 'watchStop', { workdir, consumerId: WATCH_CONSUMER_ID })
        .catch(() => undefined);
    }
    log.info('remote watch stopped', { hostId, workdir, windowId });
  }
}

let registry: RemoteWatchRegistry | null = null;

export function getRemoteWatchRegistry(mgr: RemoteFileBrowserManager): RemoteWatchRegistry {
  if (!registry) registry = new RemoteWatchRegistry(mgr);
  return registry;
}
