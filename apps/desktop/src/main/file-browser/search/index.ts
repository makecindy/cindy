import { ipcMain, BrowserWindow } from 'electron';
import type { WebContents } from 'electron';
import { RipgrepSearcher, type SearchEvent } from '@cindy/file-browser-core';

import { createLogger } from '../../logger.js';
import { getRipgrepBinaryPath } from '../../maker-host/runtime-configs.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { getRemoteFileBrowser } from '../remote-deps.js';
import {
  wslCancelSearch,
  wslCancelSenderSearch,
  wslStartSearch,
} from '../../wsl/wslFileService.desktop.js';

const log = createLogger('file-browser/search');

export const SEARCH_INVOKE = {
  START: 'maker:search:start',
  CANCEL: 'maker:search:cancel',
} as const;

export const SEARCH_PUSH = {
  EVENT: 'maker:search:event',
} as const;

interface StartArgs {
  workdir: string;
  query: string;
  caseSensitive: boolean;
  maxMatches: number;
  remoteHostId?: string | null;
}

interface CancelArgs {
  searchId: string;
  remoteHostId?: string | null;
}

interface PerWindow {
  searcher: RipgrepSearcher;
  activeId: string | null;
}

const perWindow = new WeakMap<WebContents, PerWindow>();
const wiredWindows = new Set<number>();

function getOrCreate(wc: WebContents): PerWindow {
  let entry = perWindow.get(wc);
  if (entry) return entry;

  const rgPath = getRipgrepBinaryPath();
  const searcher = new RipgrepSearcher({ rgPath, logger: log });

  searcher.on('event', (evt: SearchEvent) => {
    if (wc.isDestroyed()) return;
    wc.send(SEARCH_PUSH.EVENT, evt);
    if (evt.type !== 'match' && entry && entry.activeId === evt.searchId) {
      entry.activeId = null;
    }
  });

  entry = { searcher, activeId: null };
  perWindow.set(wc, entry);

  const win = BrowserWindow.fromWebContents(wc);
  if (win && !wiredWindows.has(win.id)) {
    wiredWindows.add(win.id);
    win.once('closed', () => {
      void wslCancelSenderSearch(wc);
      const e = perWindow.get(wc);
      if (e) {
        e.searcher.cancelAll();
        perWindow.delete(wc);
      }
      wiredWindows.delete(win.id);
    });
  }

  return entry;
}

export function registerSearchIpc(): void {
  ipcMain.handle(SEARCH_INVOKE.START, async (event, args: StartArgs) => {
    assertTrustedAppRendererEvent(event);
    if (!args || typeof args.query !== 'string' || args.query.length === 0) {
      return { ok: false as const, message: 'empty query' };
    }
    if (!args.workdir) {
      return { ok: false as const, message: 'workdir required' };
    }
    if (args.remoteHostId) {
      await wslCancelSenderSearch(event.sender);
      const localEntry = perWindow.get(event.sender);
      if (localEntry?.activeId) {
        localEntry.searcher.cancel(localEntry.activeId);
        localEntry.activeId = null;
      }
      const hostId = args.remoteHostId;
      const wc = event.sender;
      const mgr = getRemoteFileBrowser();
      let searchId: string | null = null;
      let finished = false;
      const buffered: SearchEvent[] = [];
      const forward = (data: SearchEvent): void => {
        if (!wc.isDestroyed()) wc.send(SEARCH_PUSH.EVENT, data);
        if (data.type !== 'match') {
          finished = true;
          off();
        }
      };
      const off = mgr.onHostEvent(hostId, (evt) => {
        if (evt.event !== 'search') return;
        const data = evt.data as SearchEvent;
        if (searchId === null) {
          buffered.push(data);
          return;
        }
        if (data.searchId !== searchId) return;
        forward(data);
      });
      try {
        const r = await mgr.request(hostId, 'searchStart', {
          workdir: args.workdir,
          query: args.query,
          caseSensitive: args.caseSensitive,
          maxMatches: args.maxMatches,
        });
        searchId = r.searchId;
        const replay = buffered.filter((d) => d.searchId === searchId);
        buffered.length = 0;
        if (replay.some((d) => d.type !== 'match')) {
          finished = true;
          off();
        }
        log.debug('remote search started', { hostId, searchId, queryLen: args.query.length, replay: replay.length });
        return { ok: true as const, searchId, replay };
      } catch (err) {
        off();
        log.warn('remote search start failed', { hostId, error: String(err) });
        return {
          ok: false as const,
          message: String(err),
          code: (err as Error & { code?: string }).code,
        };
      }
    }
    const existingLocal = perWindow.get(event.sender);
    if (existingLocal?.activeId) {
      existingLocal.searcher.cancel(existingLocal.activeId);
      existingLocal.activeId = null;
    }
    return wslStartSearch(
      event.sender,
      args,
      (data) => {
        if (!event.sender.isDestroyed()) event.sender.send(SEARCH_PUSH.EVENT, data);
      },
      async () => {
        const entry = getOrCreate(event.sender);
        if (entry.activeId) {
          entry.searcher.cancel(entry.activeId);
          entry.activeId = null;
        }
        const searchId = entry.searcher.start({
          workdir: args.workdir,
          query: args.query,
          caseSensitive: args.caseSensitive,
          maxMatches: args.maxMatches,
        });
        entry.activeId = searchId;
        log.debug('search started', {
          searchId,
          workdir: args.workdir,
          queryLen: args.query.length,
          caseSensitive: args.caseSensitive,
        });
        return { ok: true as const, searchId };
      },
      {
        onCancelFallback: (fallbackSearchId) => {
          const entry = perWindow.get(event.sender);
          if (!entry) return;
          entry.searcher.cancel(fallbackSearchId);
          if (entry.activeId === fallbackSearchId) entry.activeId = null;
        },
      },
    );
  });

  ipcMain.handle(SEARCH_INVOKE.CANCEL, async (event, args: CancelArgs) => {
    assertTrustedAppRendererEvent(event);
    if (!args?.searchId) return { ok: true as const };
    if (args.remoteHostId) {
      try {
        await getRemoteFileBrowser().request(args.remoteHostId, 'searchCancel', {
          searchId: args.searchId,
        });
      } catch (err) {
        log.debug('remote search cancel failed', { error: String(err) });
      }
      return { ok: true as const };
    }
    if (await wslCancelSearch(event.sender, args.searchId)) return { ok: true as const };
    const entry = perWindow.get(event.sender);
    if (!entry) return { ok: true as const };
    entry.searcher.cancel(args.searchId);
    if (entry.activeId === args.searchId) entry.activeId = null;
    return { ok: true as const };
  });

  log.info('search IPC registered');
}

export type { SearchEvent, SearchMatch, SearchEnd, SearchError, SubmatchSpan } from '@cindy/file-browser-core';
