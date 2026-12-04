import {
  historyPrefetchVersion,
  historySnapshotCovers,
  historySnapshotForCache,
  isHistoryViewUnavailable,
  selectHistoryPrefetchSessions,
  mergeHistoryPrefetchRequest, type HistoryPrefetchRequest,
  nextHistoryCacheReceipt,
  readContinuousHistoryPage,
} from '@cindy/maker-shared/message-window';
import { isSharedTaskPeer } from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { fitsHistoryDisk, historyDiskAuthority, readHistoryDisk, writeHistoryDisk } from './remoteHistoryDiskCache';
import {
  detachedRemoteHistorySnapshot,
  isRemoteHistoryViewMounted,
  updateDetachedRemoteHistoryView,
} from './remoteHistoryViews';
import { remoteSessionStore } from './remoteSessionStore';

type Reader = Pick<MobileMakerTransport, 'readHistoryView'>;

// Activity version already read ahead, per device and task, valid only while the disk entry it
// was written to is current (sign-out, account switch and cache clears invalidate it). Memory only.
const prefetchedAt = new Map<string, { version: string; current(): boolean }>();
const keyFor = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);
const running = new Map<string, { again: boolean; request: HistoryPrefetchRequest }>();

/**
 * After a list read that may follow missed pushes, read the latest history page of recently
 * changed tasks into the disk snapshot a task page restores on open. Sequential and best effort:
 * a failed read stops this run and is retried by the next refresh.
 */
export async function prefetchRemoteHistories(
  deviceId: string,
  reader: Reader,
  isCurrent: () => boolean,
  sessionIds?: ReadonlySet<string>,
  recent = sessionIds === undefined,
): Promise<void> {
  if (!deviceId || isSharedTaskPeer(deviceId)) return;
  const run = running.get(deviceId);
  if (run) {
    run.again = true;
    run.request = mergeHistoryPrefetchRequest(run.request, sessionIds, recent);
    return;
  }
  const state = { again: true, request: mergeHistoryPrefetchRequest(undefined, sessionIds, recent) };
  running.set(deviceId, state);
  try {
    while (state.again && isCurrent()) {
      state.again = false;
      const request = state.request;
      state.request = mergeHistoryPrefetchRequest(undefined, new Set());
      const candidates = selectHistoryPrefetchSessions(
        remoteSessionStore.getSessions().filter((session) => session.deviceLinkDeviceId === deviceId),
        {
          limit: request.recent ? undefined : 0, targets: request.targets,
          eligible: (session) => session.status === 'active' && session.pendingLocalCreation !== true
            && session.source !== 'plugin-page'
            && (CINDY_MAKE_ENABLED || !isCindyMakeSource(session.source))
            && remoteSessionStore.getSessionRetention(session.id) === 'regular'
            && !isRemoteHistoryViewMounted(deviceId, session.id),
          prefetchedAt: (sessionId) => {
            const entry = prefetchedAt.get(keyFor(deviceId, sessionId));
            return entry?.current() ? entry.version : undefined;
          },
        },
      );
      for (const session of candidates) {
        if (!isCurrent()) return;
        const authority = historyDiskAuthority(deviceId, session.id);
        const previous = detachedRemoteHistorySnapshot(deviceId, session.id) ?? await readHistoryDisk(authority);
        if (!historySnapshotCovers(previous, session)) {
          const readReceipt = nextHistoryCacheReceipt();
          let page;
          let latestPage;
          try {
            page = latestPage = await reader.readHistoryView(session.id);
            if (page) page = await readContinuousHistoryPage(page, previous,
              (before) => reader.readHistoryView(session.id, before),
              () => isCurrent() && authority.current() && !isRemoteHistoryViewMounted(deviceId, session.id));
          } catch (error) {
            // A Host without the history view serves tasks the old way; nothing to read ahead.
            if (isHistoryViewUnavailable(error)) return;
            throw error;
          }
          if (!page || !isCurrent() || isRemoteHistoryViewMounted(deviceId, session.id)) continue;
          const snapshot = historySnapshotForCache(page, previous, fitsHistoryDisk, latestPage);
          const cached = snapshot ? { ...snapshot, readReceipt } : null;
          if (!cached || !await writeHistoryDisk(authority, cached)) continue;
          updateDetachedRemoteHistoryView(deviceId, session.id, cached);
        }
        const version = historyPrefetchVersion(session);
        if (version !== undefined) prefetchedAt.set(keyFor(deviceId, session.id), { version, current: authority.current });
      }
    }
  } catch {
    // Offline or slow Host: the page opens through its normal read; the next refresh retries.
  } finally {
    running.delete(deviceId);
  }
}
