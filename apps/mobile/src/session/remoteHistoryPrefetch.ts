import {
  HISTORY_VIEW_GAP_MAX_PAGES,
  classifyHistoryPrefetchError,
  createHistoryPrefetchNegativeCache,
  extractRemoteHistoryError,
  historyPrefetchVersion,
  historySnapshotCovers,
  historySnapshotFromPage,
  selectHistoryPrefetchSessions,
  mergeHistoryPrefetchRequest, type HistoryPrefetchRequest,
  nextHistoryCacheReceipt,
  readContinuousHistoryPage,
} from '@cindy/maker-shared/message-window';
import { isSharedTaskPeer } from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import type { MobileMakerTransport, RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { fitHistorySnapshotForDisk, historyDiskAuthority, readHistoryDisk, writeHistoryDisk } from './remoteHistoryDiskCache';
import {
  detachedRemoteHistorySnapshot,
  isRemoteHistoryViewMounted,
  subscribeRemoteHistoryViewReadSuccess,
  updateDetachedRemoteHistoryView,
} from './remoteHistoryViews';
import { remoteSessionStore } from './remoteSessionStore';

type Reader = Pick<MobileMakerTransport, 'readHistoryView'>;

const prefetchedAt = new Map<string, { version: string; current(): boolean }>();
const negativeCache = createHistoryPrefetchNegativeCache();
subscribeRemoteHistoryViewReadSuccess((deviceId, sessionId) => {
  negativeCache.clearDeviceCapability(deviceId);
  negativeCache.clearSession(deviceId, sessionId);
});
const keyFor = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);
const running = new Map<string, { again: boolean; request: HistoryPrefetchRequest; isCurrent(): boolean }>();

export function clearRemoteHistoryPrefetchDeviceCapability(deviceId: string): void {
  if (!deviceId) return;
  negativeCache.clearDeviceCapability(deviceId);
}

export function clearRemoteHistoryPrefetchNegativeCache(deviceId?: string): void {
  if (deviceId) negativeCache.clearDevice(deviceId);
  else negativeCache.clear();
}

function needsPrefetch(deviceId: string, sessionId: string): boolean {
  return remoteSessionStore.getSessionDeviceId(sessionId) === deviceId
    && remoteSessionStore.getSessionRetention(sessionId) === 'regular'
    && !isRemoteHistoryViewMounted(deviceId, sessionId);
}

class PrefetchSuperseded extends Error {}

export function historyPrefetchInvoke(invoke: DeviceLinkActionsValue['invoke'], isCurrent: () => boolean): RemoteInvoke {
  return (deviceId, channel, args) => {
    const sessionId = args?.[0];
    if (channel !== 'local-db:messages:view' || typeof sessionId !== 'string') {
      return Promise.reject(new Error('Expected a history page read'));
    }
    const authority = historyDiskAuthority(deviceId, sessionId);
    return invoke(deviceId, channel, args, {
      background: true,
      preSend: () => {
        if (!isCurrent() || !authority.current() || !needsPrefetch(deviceId, sessionId)) throw new PrefetchSuperseded();
      },
    });
  };
}

export async function prefetchRemoteHistories(
  deviceId: string,
  reader: Reader,
  isCurrent: () => boolean,
  sessionIds?: ReadonlySet<string>,
  recent = sessionIds === undefined,
): Promise<void> {
  if (!deviceId || isSharedTaskPeer(deviceId) || !isCurrent() || negativeCache.isDeviceActive(deviceId)) return;
  const run = running.get(deviceId);
  if (run?.isCurrent()) {
    run.again = true;
    run.request = mergeHistoryPrefetchRequest(run.request, sessionIds, recent);
    return;
  }
  const state = { again: true, request: mergeHistoryPrefetchRequest(undefined, sessionIds, recent), isCurrent };
  running.set(deviceId, state);
  try {
    while (state.again && isCurrent()) {
      state.again = false;
      const request = state.request;
      state.request = mergeHistoryPrefetchRequest(undefined, new Set());
      if (negativeCache.isDeviceActive(deviceId)) return;
      const candidates = selectHistoryPrefetchSessions(
        remoteSessionStore.getSessions().filter((session) => session.deviceLinkDeviceId === deviceId),
        {
          limit: request.recent ? undefined : 0, targets: request.targets,
          eligible: (session) => session.status === 'active' && session.pendingLocalCreation !== true
            && session.source !== 'plugin-page'
            && (CINDY_MAKE_ENABLED || !isCindyMakeSource(session.source))
            && needsPrefetch(deviceId, session.id)
            && !negativeCache.isSessionActive(deviceId, session.id),
          prefetchedAt: (sessionId) => {
            const entry = prefetchedAt.get(keyFor(deviceId, sessionId));
            return entry?.current() ? entry.version : undefined;
          },
        },
      );
      for (let index = 0; index < candidates.length; index += 1) {
        if (index > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
        const session = candidates[index]!;
        if (!isCurrent() || negativeCache.isDeviceActive(deviceId)) return;
        if (!needsPrefetch(deviceId, session.id) || negativeCache.isSessionActive(deviceId, session.id)) continue;
        const authority = historyDiskAuthority(deviceId, session.id);
        const canRead = () => isCurrent() && authority.current() && needsPrefetch(deviceId, session.id);
        const previous = detachedRemoteHistorySnapshot(deviceId, session.id) ?? await readHistoryDisk(authority);
        if (!canRead()) continue;
        if (!historySnapshotCovers(previous, session)) {
          const readReceipt = nextHistoryCacheReceipt();
          const negativeFence = negativeCache.begin();
          const hostRef = deviceId.slice(0, 8);
          const sessionRef = session.id.slice(0, 8);
          const handleFailure = (error: unknown, scope: 'read' | 'gap' = 'read'): 'continue' | 'return' => {
            if (!isCurrent()) return 'return';
            if (error instanceof PrefetchSuperseded || !canRead()) return 'continue';
            const failure = classifyHistoryPrefetchError(error);
            if (failure.kind === 'session-limit' || failure.kind === 'session-terminal') {
              if (negativeCache.recordSession(deviceId, session.id, negativeFence, { isValid: authority.current })) {
                mobileDebugLog('warn', 'recovery', 'history prefetch skipped session', {
                  hostRef,
                  sessionRef,
                  code: failure.code,
                  ...(failure.reason ? { reason: failure.reason } : {}),
                });
              }
              return 'continue';
            }
            if (failure.kind === 'device-unsupported') {
              if (negativeCache.recordDevice(deviceId, negativeFence, { isValid: authority.deviceCurrent })) {
                mobileDebugLog('warn', 'recovery', 'history prefetch paused device', {
                  hostRef,
                  sessionRef,
                  code: failure.code,
                });
              }
              return 'return';
            }
            if (failure.kind === 'session-transient') {
              mobileDebugLog('debug', 'recovery', 'history prefetch range changed', {
                hostRef,
                sessionRef,
                code: failure.code,
              });
              return 'continue';
            }
            const gapScope = scope === 'gap';
            if (negativeCache.noteTransientFailure(deviceId, `${gapScope ? 'gap' : 'abort'}:${failure.code}`, negativeFence)) {
              mobileDebugLog('warn', 'recovery', gapScope ? 'history prefetch gap fill failed' : 'history prefetch aborted', {
                hostRef,
                sessionRef,
                code: failure.code,
              });
            }
            return gapScope ? 'continue' : 'return';
          };
          let page;
          let gapFailed = false;
          let gapError: unknown;
          try {
            page = await reader.readHistoryView(session.id);
            if (page) page = await readContinuousHistoryPage(page, previous,
              (before) => reader.readHistoryView(session.id, before),
              canRead,
              {
                maxPages: HISTORY_VIEW_GAP_MAX_PAGES,
                fallbackOnError: true,
                onDiagnostic: (info) => {
                  if (info.gapFallbackOnError) {
                    gapFailed = true;
                    gapError = info.gapError;
                  }
                  mobileDebugLog('info', 'recovery', 'history prefetch gap', {
                    hostRef,
                    sessionRef,
                    pages: info.gapPages,
                    capped: info.gapCapped,
                    fallbackOnError: info.gapFallbackOnError,
                  });
                },
              });
          } catch (error) {
            if (handleFailure(error) === 'return') return;
            continue;
          }
          if (gapFailed) {
            if (gapError !== undefined && handleFailure(gapError, 'gap') === 'return') return;
            continue;
          }
          if (!page || !canRead()) continue;
          negativeCache.clearDeviceCapability(deviceId);
          negativeCache.clearSession(deviceId, session.id);
          const merged = { ...historySnapshotFromPage(page, previous, { keepEarlier: true }), readReceipt };
          const cached = fitHistorySnapshotForDisk(merged);
          if (!cached || !await writeHistoryDisk(authority, cached, { preFitted: true }) || !canRead()) continue;
          updateDetachedRemoteHistoryView(deviceId, session.id, merged);
        }
        const version = historyPrefetchVersion(session);
        if (version !== undefined) {
          const prefetchKey = keyFor(deviceId, session.id);
          prefetchedAt.delete(prefetchKey);
          prefetchedAt.set(prefetchKey, { version, current: authority.current });
          while (prefetchedAt.size > 64) {
            const oldest = prefetchedAt.keys().next().value;
            if (oldest === undefined) break;
            prefetchedAt.delete(oldest);
          }
        }
      }
    }
  } catch (error) {
    if (isCurrent() && !(error instanceof PrefetchSuperseded)) {
      const code = extractRemoteHistoryError(error).code;
      if (negativeCache.noteTransientFailure(deviceId, `failed:${code}`)) {
        mobileDebugLog('warn', 'recovery', 'history prefetch failed', {
          hostRef: deviceId.slice(0, 8),
          code,
        });
      }
    }
  } finally {
    if (running.get(deviceId) === state) running.delete(deviceId);
  }
}
