import type { BrowserWindow, WebContents } from 'electron';

import { createLogger } from '../logger.js';
import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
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

type NavigationLikeEvent = { isMainFrame?: unknown; isSameDocument?: unknown };

function isCrossDocumentMainFrameNavigation(
  navEvent: unknown,
  isInPlace?: boolean,
  isMainFrame?: boolean,
): boolean {
  const eventObj =
    navEvent && typeof navEvent === 'object' ? (navEvent as NavigationLikeEvent) : null;
  const mainFrame =
    typeof eventObj?.isMainFrame === 'boolean' ? eventObj.isMainFrame : isMainFrame === true;
  const sameDocument =
    typeof eventObj?.isSameDocument === 'boolean'
      ? eventObj.isSameDocument
      : isInPlace === true;
  return mainFrame && !sameDocument;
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

  private hasWatcherFor(hostId: string, workdir: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.hostId === hostId && entry.workdir === workdir) return true;
    }
    return false;
  }

  private async stopRemoteWatchIfUnused(hostId: string, workdir: string): Promise<void> {
    if (this.hasWatcherFor(hostId, workdir)) return;
    await this.mgr
      .request(hostId, 'watchStop', { workdir, consumerId: WATCH_CONSUMER_ID })
      .catch(() => undefined);
  }

  private async stopEntry(k: string, entry: RegistryEntry, windowId: number): Promise<void> {
    if (this.entries.get(k) !== entry) return;
    this.entries.delete(k);
    entry.offClosed();
    entry.offEvent();
    entry.offReconnect();
    await this.stopRemoteWatchIfUnused(entry.hostId, entry.workdir);
    log.info('remote watch stopped', { hostId: entry.hostId, workdir: entry.workdir, windowId });
  }

  async start(
    window: BrowserWindow,
    hostId: string,
    workdir: string,
    opts: { hideMetaFiles?: boolean; showIgnoredDirs?: boolean },
    onEvent: (event: FileTreeEvent) => void,
  ): Promise<void> {
    if (window.isDestroyed()) return;
    const windowId = window.id;
    const wc: WebContents | undefined = window.webContents;
    if (wc?.isDestroyed?.()) return;
    const k = this.key(windowId, hostId, workdir);
    if (this.entries.has(k)) return;

    const watchOpts = {
      workdir,
      hideMetaFiles: opts.hideMetaFiles ?? true,
      showIgnoredDirs: opts.showIgnoredDirs === true,
      consumerId: WATCH_CONSUMER_ID,
    };

    const isWindowAlive = (): boolean => !window.isDestroyed() && !wc?.isDestroyed?.();
    let entry!: RegistryEntry;
    const isEntryActive = (): boolean => this.entries.get(k) === entry && isWindowAlive();

    const offEvent = this.mgr.onHostEvent(hostId, (evt) => {
      if (evt.event !== 'fileTree') return;
      const data = evt.data as FileTreeEvent;
      if (data.workdir !== workdir) return;
      if (!isEntryActive()) return;
      onEvent(data);
    });
    const offReconnect = this.mgr.onHostConnected(hostId, () => {
      if (!isEntryActive()) return;
      void this.mgr
        .request(hostId, 'watchStart', watchOpts)
        .then(() => {
          if (isEntryActive()) return;
          if (this.entries.get(k) === entry) {
            void this.stopEntry(k, entry, windowId);
            return;
          }
          void this.stopRemoteWatchIfUnused(hostId, workdir);
        })
        .catch((err) => log.warn('watch replay failed', { hostId, workdir, error: String(err) }));
    });
    const onRetired = () => {
      void this.stopEntry(k, entry, windowId);
    };
    const onNavigation = (
      navEvent: unknown,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => {
      if (isCrossDocumentMainFrameNavigation(navEvent, isInPlace, isMainFrame)) {
        onRetired();
      }
    };
    let offWebContents: () => void = () => {};
    entry = {
      hostId,
      workdir,
      offEvent,
      offReconnect,
      offClosed: () => {
        try {
          window.removeListener('closed', onRetired);
        } catch {
        }
        offWebContents();
        offWebContents = () => {};
      },
    };
    this.entries.set(k, entry);

    window.once('closed', onRetired);
    if (wc && typeof wc.on === 'function') {
      offWebContents = subscribeWebContentsEvents(
        wc,
        ['render-process-gone', onRetired],
        ['did-start-navigation', onNavigation],
        ['destroyed', onRetired, 'once'],
      );
    }

    try {
      await this.mgr.request(hostId, 'watchStart', watchOpts);
      if (!isEntryActive()) {
        if (this.entries.get(k) === entry) {
          await this.stopEntry(k, entry, windowId);
        } else {
          await this.stopRemoteWatchIfUnused(hostId, workdir);
        }
        return;
      }
      log.info('remote watch started', { hostId, workdir, windowId });
    } catch (err) {
      if (this.entries.get(k) === entry) {
        this.entries.delete(k);
        entry.offClosed();
      }
      offEvent();
      offReconnect();
      void this.stopRemoteWatchIfUnused(hostId, workdir);
      throw err;
    }
  }

  async stop(windowId: number, hostId: string, workdir: string): Promise<void> {
    const k = this.key(windowId, hostId, workdir);
    const entry = this.entries.get(k);
    if (!entry) return;
    await this.stopEntry(k, entry, windowId);
  }

  disposeLocal(): void {
    const existing = [...this.entries.values()];
    this.entries.clear();
    for (const entry of existing) {
      entry.offClosed();
      entry.offEvent();
      entry.offReconnect();
    }
  }
}

let registry: RemoteWatchRegistry | null = null;
let registryManager: RemoteFileBrowserManager | null = null;

export function getRemoteWatchRegistry(mgr: RemoteFileBrowserManager): RemoteWatchRegistry {
  if (!registry || registryManager !== mgr) {
    registry?.disposeLocal();
    registry = new RemoteWatchRegistry(mgr);
    registryManager = mgr;
  }
  return registry;
}
