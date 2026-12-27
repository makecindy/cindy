import path from 'node:path';
import type { BrowserWindow, WebContents } from 'electron';

import {
  loadIgnoreMatcher,
  WATCH_ALWAYS_IGNORE,
  XDT_TMP_SUFFIX,
  type Matcher,
} from '@cindy/file-browser-core';

import { REVEALABLE_IGNORE_DIR_NAMES } from '../../shared/ignoreNames.js';
import { createLogger } from '../logger.js';
import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import type { WatchedFsEvent } from '../watcher-host/protocol.js';
import type {
  WatcherHostSubscription,
  WatcherHostErrorHandler,
  WatcherHostEventsHandler,
} from '../watcher-host/WatcherHostClient.js';

const log = createLogger('file-browser/watcher');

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

export type FileTreeEventType =
  | 'add'
  | 'change'
  | 'unlink'
  | 'addDir'
  | 'unlinkDir';

export interface FileTreeEvent {
  workdir: string;
  type: FileTreeEventType;
  relPath: string;
}

export type WatcherSubscribeFn = (
  dir: string,
  ignore: string[],
  onEvents: WatcherHostEventsHandler,
  onError: WatcherHostErrorHandler,
) => Promise<WatcherHostSubscription>;

const defaultSubscribeFn: WatcherSubscribeFn = async (dir, ignore, onEvents, onError) => {
  const { watcherHostClient } = await import('../watcher-host/index.js');
  return watcherHostClient.subscribe(dir, ignore, onEvents, onError);
};

const STOP_GRACE_MS = 1500;

interface WatcherEntry {
  offClosed: () => void;
  handle: WatcherHostSubscription | null;
  matcher: Matcher;
  hideMetaFiles: boolean;
  showIgnoredDirs: boolean;
  onEvent: (event: FileTreeEvent) => void;
  state: 'active' | 'stop-scheduled';
  graceTimer: ReturnType<typeof setTimeout> | null;
}

const PREFILTER_ALWAYS = ['.git', '.svn', '.hg', ...WATCH_ALWAYS_IGNORE].map((name) => name.toLowerCase());
const PREFILTER_DEFAULT = [...new Set([...PREFILTER_ALWAYS, ...REVEALABLE_IGNORE_DIR_NAMES, '.turbo'])];

const caseInsensitiveName = (name: string): string =>
  [...name]
    .map((ch) => (/[A-Za-z]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch))
    .join('');

const ignoreGlobsForDirs = (names: readonly string[]): string[] =>
  names.flatMap((name) => {
    const dir = caseInsensitiveName(name);
    return [`**/${dir}/*`, `**/${dir}/**/*`];
  });

function buildIgnoreList(opts: { showIgnoredDirs: boolean }): string[] {
  return ignoreGlobsForDirs(opts.showIgnoredDirs ? PREFILTER_ALWAYS : PREFILTER_DEFAULT);
}

export class WatcherManager {
  private readonly entries = new Map<string, WatcherEntry>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly subscribeFn: WatcherSubscribeFn;

  constructor(subscribeFn: WatcherSubscribeFn = defaultSubscribeFn) {
    this.subscribeFn = subscribeFn;
  }

  private key(windowId: number, workdir: string): string {
    return `${windowId}::${workdir}`;
  }

  private enqueue(k: string, op: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(k) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(op);
    this.chains.set(k, next);
    void next.then(
      () => {
        if (this.chains.get(k) === next) this.chains.delete(k);
      },
      () => {
        if (this.chains.get(k) === next) this.chains.delete(k);
      },
    );
    return next;
  }

  async start(
    window: BrowserWindow,
    workdir: string,
    opts: { hideMetaFiles?: boolean; showIgnoredDirs?: boolean },
    onEvent: (event: FileTreeEvent) => void,
  ): Promise<void> {
    if (window.isDestroyed()) return;
    const windowId = window.id;
    const wc: WebContents | undefined = window.webContents;
    if (wc?.isDestroyed?.()) return;
    const k = this.key(windowId, workdir);
    const hideMetaFiles = opts.hideMetaFiles ?? true;
    const showIgnoredDirs = opts.showIgnoredDirs === true;
    await this.enqueue(k, async () => {
      if (window.isDestroyed() || wc?.isDestroyed?.()) {
        if (this.entries.has(k)) {
          await this.doStop(k, { onlyIfScheduled: false });
        }
        return;
      }
      const existing = this.entries.get(k);
      if (existing) {
        if (existing.state === 'stop-scheduled') {
          if (existing.graceTimer) clearTimeout(existing.graceTimer);
          existing.graceTimer = null;
          existing.state = 'active';
          log.debug(`watcher revived within stop grace: ${k}`);
        }
        existing.onEvent = onEvent;
        if (
          existing.hideMetaFiles === hideMetaFiles &&
          existing.showIgnoredDirs === showIgnoredDirs
        ) {
          return;
        }
        await this.doStop(k, { onlyIfScheduled: false });
      }
      await this.doStart(window, wc, workdir, k, hideMetaFiles, showIgnoredDirs, onEvent);
    });
  }

  async stop(windowId: number, workdir: string): Promise<void> {
    const k = this.key(windowId, workdir);
    await this.enqueue(k, () => this.scheduleStop(k));
  }

  private async scheduleStop(k: string): Promise<void> {
    const entry = this.entries.get(k);
    if (!entry || entry.state === 'stop-scheduled') return;
    entry.state = 'stop-scheduled';
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      void this.enqueue(k, () => this.doStop(k, { onlyIfScheduled: true }));
    }, STOP_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  async stopAllForWindow(windowId: number): Promise<void> {
    const prefix = `${windowId}::`;
    const targets = [...this.entries.keys()].filter((k) => k.startsWith(prefix));
    for (const k of targets) {
      const wd = k.slice(prefix.length);
      await this.stop(windowId, wd);
    }
  }

  private async doStart(
    window: BrowserWindow,
    wc: WebContents | undefined,
    workdir: string,
    k: string,
    hideMetaFiles: boolean,
    showIgnoredDirs: boolean,
    onEvent: (event: FileTreeEvent) => void,
  ): Promise<void> {
    if (this.entries.has(k)) {
      log.debug(`watcher already running for ${k}`);
      return;
    }
    if (window.isDestroyed() || wc?.isDestroyed?.()) {
      return;
    }

    let retired = false;
    let registered = false;
    let entry!: WatcherEntry;
    const retire = () => {
      if (retired) return;
      retired = true;
      if (registered) {
        void this.enqueue(k, () => this.doStop(k, { onlyIfScheduled: false, expectedEntry: entry }));
      }
    };
    const onNavigation = (
      navEvent: unknown,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => {
      if (isCrossDocumentMainFrameNavigation(navEvent, isInPlace, isMainFrame)) {
        retire();
      }
    };
    let offWebContents: () => void = () => {};
    const detachLifecycle = () => {
      try {
        window.removeListener('closed', retire);
      } catch {
      }
      offWebContents();
      offWebContents = () => {};
    };
    window.once('closed', retire);
    if (wc && typeof wc.on === 'function') {
      offWebContents = subscribeWebContentsEvents(
        wc,
        ['render-process-gone', retire],
        ['did-start-navigation', onNavigation],
        ['destroyed', retire, 'once'],
      );
    }

    let matcher: Matcher;
    try {
      matcher = await loadIgnoreMatcher(workdir, {
        hideMetaFiles,
        honorVcsIgnore: false,
        showIgnoredDirs,
      });
    } catch (err) {
      detachLifecycle();
      throw err;
    }
    if (retired || window.isDestroyed() || wc?.isDestroyed?.()) {
      detachLifecycle();
      return;
    }
    const ignore = buildIgnoreList({ showIgnoredDirs });

    entry = {
      offClosed: detachLifecycle,
      handle: null,
      matcher,
      hideMetaFiles,
      showIgnoredDirs,
      onEvent,
      state: 'active',
      graceTimer: null,
    };

    const startedAt = Date.now();
    let handle: WatcherHostSubscription;
    try {
      handle = await this.subscribeFn(
        workdir,
        ignore,
        (events: WatchedFsEvent[]) => {
          if (retired || window.isDestroyed() || wc?.isDestroyed?.()) return;
          for (const event of events) {
            const rel = path.relative(workdir, event.path).replace(/\\/g, '/');
            if (rel === '' || rel.startsWith('..')) continue;
            if (rel.endsWith(XDT_TMP_SUFFIX)) continue;
            if (entry.matcher.ignores(rel, false) && entry.matcher.ignores(rel, true)) continue;
            let type: FileTreeEventType;
            switch (event.type) {
              case 'create':
                type = 'add';
                break;
              case 'update':
                type = 'change';
                break;
              case 'delete':
                type = 'unlink';
                break;
              default:
                continue;
            }
            entry.onEvent({ workdir, type, relPath: rel });
          }
        },
        (message) => {
          log.error(`watcher error for ${k}: ${message}`);
        },
      );
    } catch (err) {
      detachLifecycle();
      log.error(`failed to subscribe ${k}:`, err);
      throw err;
    }

    if (retired || window.isDestroyed() || wc?.isDestroyed?.()) {
      detachLifecycle();
      try {
        await handle.unsubscribe();
      } catch (err) {
        log.warn(`watcher close failed for ${k}:`, err);
      }
      return;
    }

    entry.handle = handle;
    this.entries.set(k, entry);
    registered = true;

    log.info(
      `watcher started: ${k} via=watcher-host subscribe=${Date.now() - startedAt}ms ignorePrefilter=${ignore.length}`,
    );
  }

  private async doStop(
    k: string,
    opts: { onlyIfScheduled: boolean; expectedEntry?: WatcherEntry },
  ): Promise<void> {
    const entry = this.entries.get(k);
    if (!entry) return;
    if (opts.expectedEntry && entry !== opts.expectedEntry) return;
    if (opts.onlyIfScheduled && entry.state !== 'stop-scheduled') return;
    this.entries.delete(k);
    entry.offClosed();
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    try {
      await entry.handle?.unsubscribe();
      log.info(`watcher stopped: ${k}`);
    } catch (err) {
      log.warn(`watcher close failed for ${k}:`, err);
    }
  }
}

export const watcherManager = new WatcherManager();
