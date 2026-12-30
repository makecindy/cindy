import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { findAskQuestionContextTarget, type AskQuestion } from '@cindy/maker-shared/interaction';
import { historyViewEndMs, historyViewLeaves } from '@cindy/maker-shared/message-window';
import type { ConversationSearchJump } from '../../../../shared/conversationSearchJump';
import { toAskQuestionContextMessages } from '@/components/chat/AskUserQuestionBubble';
import { hasChatTaskFocusTarget, subscribeChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { createLogger } from '@/lib/logger';
import {
  getRemoteHistoryView,
  makerChatStore,
  mapServerMessages,
  type ChatMessage,
  type HistoryChatMessage,
} from '@/lib/makerChatStore';
import { aroundMessagesByClientIdFor } from '@/lib/makerTransport';
import type { FollowingMessagesRequest, FollowingMessagesResult } from '@/components/chat/useFollowingMessages';
import { canFocusWithoutJumpLoad } from '@/lib/searchJumpTargeting';
import { toast } from '@/lib/toast';
import {
  loadNewerSessionHistoryLocation,
  locateSessionHistoryHit,
  locateSessionNavTarget,
  locateSessionSearchJump,
  type SessionHistoryLocation,
} from '../lib/sessionHistoryLocation';

const log = createLogger('CCAgentSessionView');
const pendingHistorySearchCancelers = new Map<string, Set<() => void>>();

export function cancelPendingHistorySearch(sessionId: string): void {
  const listeners = pendingHistorySearchCancelers.get(sessionId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export interface AskSourceAnchorLookup {
  persistId?: string;
  requestId?: string;
  questions?: readonly AskQuestion[];
}

function historySnapshotContainsMessage(
  snapshot: ReturnType<NonNullable<ReturnType<typeof getRemoteHistoryView>>['getSnapshot']>,
  predicate: (row: HistoryChatMessage) => boolean,
): boolean {
  if (!snapshot.ready) return false;
  if (
    historyViewLeaves(snapshot.items).some(
      (item) => item.type === 'messages' && item.messages.some(predicate),
    )
  ) {
    return true;
  }
  for (const [key, detail] of snapshot.details.entries()) {
    if (snapshot.expanded.has(key) && detail.messages.some(predicate)) {
      return true;
    }
  }
  return false;
}

export function useSessionMessageNavigation(
  sessionId: string | undefined,
  clearedAt: string | null | undefined,
  searchBoundary: number | undefined,
  isBotSearch: boolean,
  options?: {
    locateCloudMessage?: (clientId: string) => Promise<boolean>;
  },
) {
  const locateCloudMessage = options?.locateCloudMessage;
  const { t } = useTranslation();
  const [focusedMessageTarget, setFocusedMessageTarget] = useState<{
    sessionId: string;
    clientId: string;
    requestId: number;
  } | null>(null);
  const currentSessionIdRef = useRef(sessionId);
  currentSessionIdRef.current = sessionId;
  const requestFocusMessage = useCallback((clientId: string) => {
    if (!sessionId || currentSessionIdRef.current !== sessionId) return;
    setFocusedMessageTarget((current) => ({
      sessionId,
      clientId,
      requestId: (current?.requestId ?? 0) + 1,
    }));
  }, [sessionId]);
  useEffect(() => { setFocusedMessageTarget(null); }, [sessionId]);
  const activeFocusedMessageTarget = sessionId && focusedMessageTarget?.sessionId === sessionId
    ? focusedMessageTarget
    : null;

  const searchGeneration = useRef(0);
  const pendingHistorySearchGeneration = useRef<number | null>(null);
  const [readingLocation, setReadingLocation] = useState<SessionHistoryLocation | null>(null);
  const readingRef = useRef<SessionHistoryLocation | null>(null);
  const changeReadingLocation = useCallback((next: SessionHistoryLocation | null) => {
    if (readingRef.current !== next) readingRef.current?.section.setActive(false);
    readingRef.current = next;
    setReadingLocation(next);
  }, []);
  useLayoutEffect(() => {
    changeReadingLocation(null);
    return () => {
      searchGeneration.current++;
      readingRef.current?.section.setActive(false);
      readingRef.current = null;
    };
  }, [sessionId, clearedAt, searchBoundary, isBotSearch, changeReadingLocation]);
  const exitReadingLocation = useCallback(() => {
    searchGeneration.current++;
    setFocusedMessageTarget(null);
    changeReadingLocation(null);
  }, [changeReadingLocation]);
  const locateNavRailTarget = useCallback(
    async (clientId: string, isCurrent?: () => boolean): Promise<boolean> => {
      if (!sessionId) return false;
      const generation = ++searchGeneration.current;
      const current = () =>
        generation === searchGeneration.current && (isCurrent ? isCurrent() : true);
      try {
        const result = await locateSessionNavTarget(
          sessionId,
          clientId,
          searchBoundary,
          readingRef.current,
          current,
        );
        if (!current()) return false;
        if (!result && clientId.startsWith('cloud-history:') && locateCloudMessage) {
          const found = await locateCloudMessage(clientId);
          if (!current()) return false;
          if (found) {
            changeReadingLocation(null);
            return true;
          }
        }
        if (!result) {
          toast.error(t('ccAgent.search.jumpFailed'));
          return false;
        }
        changeReadingLocation(result.location);
        return true;
      } catch (error) {
        if (current()) {
          log.warn('Failed to locate nav rail target:', error);
          toast.error(t('ccAgent.search.jumpFailed'));
        }
        return false;
      }
    },
    [sessionId, searchBoundary, changeReadingLocation, locateCloudMessage, t],
  );
  const tail = sessionId ? getRemoteHistoryView(sessionId) : undefined;
  useLayoutEffect(() => {
    if (!sessionId) return;
    const unsubscribe = makerChatStore.subscribeToMessageRemovals(sessionId, exitReadingLocation);
    const unsubscribeReset = (readingLocation?.tail ?? tail)?.subscribeToReset(exitReadingLocation);
    return () => {
      unsubscribe();
      unsubscribeReset?.();
    };
  }, [sessionId, tail, readingLocation?.tail, exitReadingLocation]);

  const loadFollowingMessages = useCallback(async (
    { isCurrent, beforeExit }: FollowingMessagesRequest,
  ): Promise<FollowingMessagesResult> => {
    const reading = readingRef.current;
    if (!reading) return 'stale';
    const generation = searchGeneration.current;
    const current = () => generation === searchGeneration.current && reading === readingRef.current && isCurrent();
    try {
      const outcome = await loadNewerSessionHistoryLocation(reading, current);
      if (!current()) return 'stale';
      if (outcome === 'reconnect-failed' || reading.section.getSnapshot().newerError) return 'failed';
      if (outcome !== 'connected') return outcome === 'extended' ? outcome : 'stale';
      beforeExit();
      changeReadingLocation(null);
      return 'connected';
    } catch (error) {
      if (!current()) return 'stale';
      log.warn('Failed to load following messages:', error);
      return 'failed';
    }
  }, [changeReadingLocation]);
  const resumeTimeline = useCallback(async () => {
    if (readingRef.current) exitReadingLocation();
  }, [exitReadingLocation]);
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const cancelPending = () => {
      if (
        pendingHistorySearchGeneration.current === null ||
        pendingHistorySearchGeneration.current !== searchGeneration.current
      ) {
        return;
      }
      pendingHistorySearchGeneration.current = null;
      searchGeneration.current++;
    };
    let listeners = pendingHistorySearchCancelers.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      pendingHistorySearchCancelers.set(sessionId, listeners);
    }
    listeners.add(cancelPending);
    const unsubscribe = subscribeChatTaskFocus((focusSessionId, clientId, source) => {
      if (cancelled || focusSessionId !== sessionId) return;
      const generation = ++searchGeneration.current;
      const current = () => !cancelled && generation === searchGeneration.current;
      if (source === 'history-search') {
        pendingHistorySearchGeneration.current = generation;
        void locateSessionHistoryHit(sessionId, clientId, searchBoundary, isBotSearch, readingRef.current, current)
          .then(async (result) => {
            if (!current()) return;
            if (result) {
              changeReadingLocation(result.location);
              requestFocusMessage(clientId);
              return;
            }
            if (clientId.startsWith('cloud-history:') && locateCloudMessage) {
              const found = await locateCloudMessage(clientId);
              if (!current()) return;
              if (found) {
                changeReadingLocation(null);
                requestFocusMessage(clientId);
                return;
              }
            }
            throw new Error('Search hit unavailable');
          })
          .catch(() => { if (current()) toast.error(t('ccAgent.search.jumpFailed')); })
          .finally(() => {
            if (pendingHistorySearchGeneration.current === generation) {
              pendingHistorySearchGeneration.current = null;
            }
          });
        return;
      }
      if (hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
        changeReadingLocation(null);
        requestFocusMessage(clientId);
        return;
      }
      void makerChatStore
        .loadAroundMessageClientId(sessionId, clientId, { radius: 60 })
        .then((message) => {
          if (!current()) return;
          if (message || hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
            changeReadingLocation(null);
            requestFocusMessage(message?.clientId ?? clientId);
            return;
          }
          toast.error(t('ccAgent.search.jumpFailed'));
        })
        .catch((err) => {
          if (!current()) return;
          if (hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
            changeReadingLocation(null);
            requestFocusMessage(clientId);
            return;
          }
          log.warn('Failed to load chat task focus context:', err);
          toast.error(t('ccAgent.search.jumpFailed'));
        });
    });
    return () => {
      cancelled = true;
      pendingHistorySearchGeneration.current = null;
      listeners.delete(cancelPending);
      if (listeners.size === 0) pendingHistorySearchCancelers.delete(sessionId);
      unsubscribe();
    };
  }, [requestFocusMessage, sessionId, t, searchBoundary, isBotSearch, changeReadingLocation, locateCloudMessage]);

  const jumpToSearchHit = useCallback((jump: ConversationSearchJump, consume: () => void) => {
    if (!sessionId || jump.sessionId !== sessionId) return;
    const generation = ++searchGeneration.current;
    let cancelled = false;
    const finish = (loadedClientId?: string) => {
      if (cancelled) return;
      if (generation === searchGeneration.current) {
        const clientId = loadedClientId ?? makerChatStore.getSnapshot(sessionId).messages
          .find(message => message.clientId === jump.messageClientId)?.clientId;
        if (clientId) {
          changeReadingLocation(null);
          requestFocusMessage(clientId);
        } else {
          toast.error(t('ccAgent.search.jumpFailed'));
        }
      }
      consume();
    };
    const tryCloudFallback = () => {
      if (!jump.messageClientId.startsWith('cloud-history:') || !locateCloudMessage) {
        finish();
        return;
      }
      void locateCloudMessage(jump.messageClientId).then(
        found => finish(found ? jump.messageClientId : undefined),
        error => {
          if (cancelled) return;
          if (generation === searchGeneration.current) log.warn('Failed to load cloud search hit context:', error);
          finish();
        },
      );
    };
    if (canFocusWithoutJumpLoad(makerChatStore.getSnapshot(sessionId), jump.messageClientId)) {
      finish(jump.messageClientId);
      return;
    }
    if (tail?.getSnapshot().ready && !jump.messageClientId.startsWith('cloud-history:')) {
      const current = () => !cancelled && generation === searchGeneration.current;
      void locateSessionSearchJump(sessionId, jump.messageClientId, searchBoundary, readingRef.current, current)
        .then((result) => {
          if (current() && result) {
            changeReadingLocation(result.location);
            requestFocusMessage(jump.messageClientId);
            consume();
          } else finish();
        }, () => finish());
      return () => { cancelled = true; };
    }
    const loadAround = jump.messageIdKind === 'clientId'
      ? makerChatStore.loadAroundMessageClientId
      : makerChatStore.loadAroundMessage;
    void loadAround(sessionId, jump.messageId, { radius: 60 }).then(
      message => {
        if (message?.clientId) {
          finish(message.clientId);
          return;
        }
        tryCloudFallback();
      },
      error => {
        if (cancelled) return;
        if (generation === searchGeneration.current) log.warn('Failed to load search hit context:', error);
        tryCloudFallback();
      },
    );
    return () => { cancelled = true; };
  }, [sessionId, tail, searchBoundary, changeReadingLocation, requestFocusMessage, t, locateCloudMessage]);

  const locateFocusMessage = useCallback(
    (
      clientId: string,
      options?: { resolveAskAnchor?: AskSourceAnchorLookup },
    ) => {
      if (!sessionId || !clientId) return;
      const withinBoundary = (row: ChatMessage): boolean => {
        if (searchBoundary === undefined) return true;
        const ms = Date.parse(row.createdAt ?? '');
        return Number.isNaN(ms) || ms >= searchBoundary;
      };
      if (!options?.resolveAskAnchor) {
        const tail = getRemoteHistoryView(sessionId);
        const reading = readingRef.current;
        const matchesClient = (row: ChatMessage) => row.clientId === clientId && withinBoundary(row);
        if (
          tail
          && reading?.tail === tail
          && reading.sessionId === sessionId
          && historySnapshotContainsMessage(reading.section.getSnapshot(), matchesClient)
        ) {
          pendingHistorySearchGeneration.current = null;
          searchGeneration.current++;
          requestFocusMessage(clientId);
          return;
        }
        const tailSnapshot = tail?.getSnapshot();
        if (tail && tailSnapshot?.ready) {
          const inTailSnapshot = historySnapshotContainsMessage(tailSnapshot, matchesClient);
          const liveRow = !inTailSnapshot
            ? makerChatStore.getSnapshot(sessionId).messages.find(matchesClient)
            : undefined;
          const tailEndMs = liveRow ? historyViewEndMs(tailSnapshot) : 0;
          const liveRowMs = liveRow ? Date.parse(liveRow.createdAt ?? '') : Number.NaN;
          const isLiveTailRow = Boolean(
            liveRow && (
              liveRow.isStreaming === true
              || !tailSnapshot.hasMore
              || (!Number.isNaN(liveRowMs) && tailEndMs > 0 && liveRowMs >= tailEndMs)
            ),
          );
          if (inTailSnapshot || isLiveTailRow) {
            pendingHistorySearchGeneration.current = null;
            searchGeneration.current++;
            if (reading) changeReadingLocation(null);
            requestFocusMessage(clientId);
            return;
          }
        } else if (makerChatStore.getSnapshot(sessionId).messages.some(matchesClient)) {
          pendingHistorySearchGeneration.current = null;
          searchGeneration.current++;
          if (reading) changeReadingLocation(null);
          requestFocusMessage(clientId);
          return;
        }
      }

      const generation = ++searchGeneration.current;
      pendingHistorySearchGeneration.current = generation;
      const current = () => generation === searchGeneration.current;
      void (async () => {
        try {
          let targetClientId = clientId;
          if (options?.resolveAskAnchor) {
            const anchorId = options.resolveAskAnchor.persistId || clientId;
            const rows = await aroundMessagesByClientIdFor(sessionId, anchorId, { radius: 20 });
            if (!current()) return;
            const sessionRows = rows.filter((row) => row.sessionId === sessionId);
            const mapped = mapServerMessages(sessionRows).filter(withinBoundary);
            const resolved = findAskQuestionContextTarget(toAskQuestionContextMessages(mapped), {
              persistId: anchorId,
              requestId: options.resolveAskAnchor.requestId,
              questions: options.resolveAskAnchor.questions,
              isPending: true,
              assumeNewerMessages: true,
              allowPendingAnchorTarget: false,
            });
            if (!resolved || resolved.resolveAroundAnchor) {
              toast.error(t('ccAgent.search.jumpFailed'));
              return;
            }
            targetClientId = resolved.clientId;
          }
          const result = await locateSessionNavTarget(
            sessionId,
            targetClientId,
            searchBoundary,
            readingRef.current,
            current,
          );
          if (!current()) return;
          if (result) {
            changeReadingLocation(result.location);
            requestFocusMessage(targetClientId);
            return;
          }
          if (targetClientId.startsWith('cloud-history:') && locateCloudMessage) {
            const found = await locateCloudMessage(targetClientId);
            if (!current()) return;
            if (found) {
              changeReadingLocation(null);
              requestFocusMessage(targetClientId);
              return;
            }
          }
          toast.error(t('ccAgent.search.jumpFailed'));
        } catch (error) {
          if (current()) {
            log.warn('Failed to locate message target:', error);
            toast.error(t('ccAgent.search.jumpFailed'));
          }
        } finally {
          if (pendingHistorySearchGeneration.current === generation) {
            pendingHistorySearchGeneration.current = null;
          }
        }
      })();
    },
    [sessionId, searchBoundary, changeReadingLocation, requestFocusMessage, locateCloudMessage, t],
  );

  return {
    focusedMessageTarget: activeFocusedMessageTarget,
    requestFocusMessage,
    locateFocusMessage,
    readingLocation,
    resumeTimeline,
    loadFollowingMessages,
    exitReadingLocation,
    locateNavRailTarget,
    jumpToSearchHit,
  };
}
