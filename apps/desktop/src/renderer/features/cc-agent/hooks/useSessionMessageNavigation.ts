import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ConversationSearchJump } from '../../../../shared/conversationSearchJump';
import { hasChatTaskFocusTarget, subscribeChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { createLogger } from '@/lib/logger';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { canFocusWithoutJumpLoad } from '@/lib/searchJumpTargeting';
import { toast } from '@/lib/toast';
import type { MessageFocusPlacement } from '@/components/chat/MessageStream';
import {
  extendSessionHistoryLocation,
  locateSessionHistoryHit,
  locateSessionNavTarget,
  type SessionHistoryLocation,
} from '../lib/sessionHistoryLocation';

const log = createLogger('CCAgentSessionView');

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
    clientId: string;
    requestId: number;
    placement?: MessageFocusPlacement;
  } | null>(null);
  const requestFocusMessage = useCallback((clientId: string, placement?: MessageFocusPlacement) => {
    setFocusedMessageTarget((current) => ({
      clientId,
      requestId: (current?.requestId ?? 0) + 1,
      ...(placement ? { placement } : {}),
    }));
  }, []);
  useEffect(() => { setFocusedMessageTarget(null); }, [sessionId]);

  const searchGeneration = useRef(0);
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
    [sessionId, searchBoundary, changeReadingLocation, t],
  );
  const resumeTimeline = useCallback(async (anchor?: ChatMessage) => {
    const reading = readingRef.current;
    if (!reading) return;
    const generation = ++searchGeneration.current;
    const current = () => generation === searchGeneration.current && reading === readingRef.current;
    if (anchor?.createdAt) {
      const outcome = await extendSessionHistoryLocation(reading, anchor, current);
      if (!current() || outcome === 'extended') return;
      if (!outcome) throw new Error('History sections no longer overlap');
      requestFocusMessage(anchor.clientId);
    } else {
      const latest = makerChatStore.getSnapshot(reading.sessionId).messages.at(-1);
      if (latest) requestFocusMessage(latest.clientId);
      else setFocusedMessageTarget(null);
    }
    changeReadingLocation(null);
  }, [changeReadingLocation, requestFocusMessage]);
  const navigateHistoryHit = useCallback(async (
    clientId: string,
    placement?: MessageFocusPlacement,
  ): Promise<boolean> => {
    if (!sessionId) return false;
    const generation = ++searchGeneration.current;
    const current = () => generation === searchGeneration.current && (placement?.isCurrent() ?? true);
    try {
      const result = await locateSessionHistoryHit(
        sessionId, clientId, searchBoundary, isBotSearch, readingRef.current, current,
      );
      if (!current()) return false;
      if (result) {
        changeReadingLocation(result.location);
      } else {
        const found = clientId.startsWith('cloud-history:') && await locateCloudMessage?.(clientId);
        if (!current()) return false;
        if (!found) throw new Error('Search hit unavailable');
        changeReadingLocation(null);
      }
      requestFocusMessage(clientId, placement && { ...placement, isCurrent: current });
      return true;
    } catch {
      if (current()) toast.error(t('ccAgent.search.jumpFailed'));
      return false;
    }
  }, [sessionId, searchBoundary, isBotSearch, locateCloudMessage, changeReadingLocation, requestFocusMessage, t]);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const unsubscribe = subscribeChatTaskFocus((focusSessionId, clientId, source) => {
      if (cancelled || focusSessionId !== sessionId) return;
      if (source === 'history-search') {
        void navigateHistoryHit(clientId);
        return;
      }
      const generation = ++searchGeneration.current;
      const current = () => !cancelled && generation === searchGeneration.current;
      changeReadingLocation(null);
      if (hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
        requestFocusMessage(clientId);
        return;
      }
      void makerChatStore
        .loadAroundMessageClientId(sessionId, clientId, { radius: 60 })
        .then((message) => {
          if (!current()) return;
          if (message || hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
            requestFocusMessage(message?.clientId ?? clientId);
            return;
          }
          toast.error(t('ccAgent.search.jumpFailed'));
        })
        .catch((err) => {
          if (!current()) return;
          if (hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
            requestFocusMessage(clientId);
            return;
          }
          log.warn('Failed to load chat task focus context:', err);
          toast.error(t('ccAgent.search.jumpFailed'));
        });
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [requestFocusMessage, sessionId, t, changeReadingLocation, navigateHistoryHit]);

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
  }, [sessionId, changeReadingLocation, requestFocusMessage, t, locateCloudMessage]);

  return {
    focusedMessageTarget,
    requestFocusMessage,
    readingLocation,
    resumeTimeline,
    exitReadingLocation,
    locateNavRailTarget,
    navigateHistoryHit,
    jumpToSearchHit,
  };
}
