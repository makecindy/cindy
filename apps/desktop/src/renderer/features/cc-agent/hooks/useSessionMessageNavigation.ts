import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ConversationSearchJump } from '../../../../shared/conversationSearchJump';
import { focusBlockingAnnotationPreview } from '@/components/chat/messageStreamAnnotationGuard';
import { hasChatTaskFocusTarget, subscribeChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { createLogger } from '@/lib/logger';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { canFocusWithoutJumpLoad } from '@/lib/searchJumpTargeting';
import { toast } from '@/lib/toast';
import { extendSessionHistoryLocation, locateSessionHistoryHit, type SessionHistoryLocation } from '../lib/sessionHistoryLocation';

const log = createLogger('CCAgentSessionView');

export function useSessionMessageNavigation(
  sessionId: string | undefined,
  clearedAt: string | null | undefined,
  searchBoundary: number | undefined,
  isBotSearch: boolean,
) {
  const { t } = useTranslation();
  const [focusedMessageTarget, setFocusedMessageTarget] = useState<{
    clientId: string;
    requestId: number;
  } | null>(null);
  const requestFocusMessage = useCallback((clientId: string) => {
    setFocusedMessageTarget((current) => ({
      clientId,
      requestId: (current?.requestId ?? 0) + 1,
    }));
  }, []);
  useEffect(() => { setFocusedMessageTarget(null); }, [sessionId]);

  const searchGeneration = useRef(0);
  const previewStreamId = useId();
  const [readingLocation, setReadingLocation] = useState<SessionHistoryLocation | null>(null);
  const readingRef = useRef<SessionHistoryLocation | null>(null);
  const changeReadingLocation = useCallback((next: SessionHistoryLocation | null) => {
    const previous = readingRef.current;
    if (previous === next) return true;
    if (focusBlockingAnnotationPreview(true, previewStreamId)) {
      if (next?.section !== previous?.section) next?.section.setActive(false);
      return false;
    }
    previous?.section.setActive(false);
    readingRef.current = next;
    setReadingLocation(next);
    return true;
  }, [previewStreamId]);
  useLayoutEffect(() => {
    setReadingLocation(null);
    return () => {
      searchGeneration.current++;
      readingRef.current?.section.setActive(false);
      readingRef.current = null;
    };
  }, [sessionId, clearedAt, searchBoundary, isBotSearch]);
  const resumeTimeline = useCallback(async (anchor?: ChatMessage) => {
    const reading = readingRef.current;
    if (!reading) return;
    const generation = ++searchGeneration.current;
    const current = () => generation === searchGeneration.current && reading === readingRef.current;
    if (anchor?.createdAt) {
      const outcome = await extendSessionHistoryLocation(reading, anchor, current);
      if (!current() || outcome === 'extended') return;
      if (!outcome) throw new Error('History sections no longer overlap');
    }
    if (!changeReadingLocation(null)) return;
    const target = anchor?.createdAt ? anchor : makerChatStore.getSnapshot(reading.sessionId).messages.at(-1);
    if (target) requestFocusMessage(target.clientId);
    else setFocusedMessageTarget(null);
  }, [changeReadingLocation, requestFocusMessage]);
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const unsubscribe = subscribeChatTaskFocus((focusSessionId, clientId, source) => {
      if (cancelled || focusSessionId !== sessionId) return;
      const generation = ++searchGeneration.current;
      const current = () => !cancelled && generation === searchGeneration.current;
      if (source === 'history-search') {
        void locateSessionHistoryHit(sessionId, clientId, searchBoundary, isBotSearch, readingRef.current, current)
          .then(result => {
            if (!current()) return;
            if (!result) throw new Error('Search hit unavailable');
            if (!changeReadingLocation(result.location)) return;
            requestFocusMessage(clientId);
          })
          .catch(() => { if (current()) toast.error(t('ccAgent.search.jumpFailed')); });
        return;
      }
      if (!changeReadingLocation(null)) return;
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
  }, [requestFocusMessage, sessionId, t, searchBoundary, isBotSearch, changeReadingLocation]);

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
          if (changeReadingLocation(null)) requestFocusMessage(clientId);
        } else {
          toast.error(t('ccAgent.search.jumpFailed'));
        }
      }
      consume();
    };
    if (canFocusWithoutJumpLoad(makerChatStore.getSnapshot(sessionId), jump.messageClientId)) {
      finish(jump.messageClientId);
      return;
    }
    const loadAround = jump.messageIdKind === 'clientId'
      ? makerChatStore.loadAroundMessageClientId
      : makerChatStore.loadAroundMessage;
    void loadAround(sessionId, jump.messageId, { radius: 60 }).then(
      message => finish(message?.clientId),
      error => {
        if (cancelled) return;
        if (generation === searchGeneration.current) log.warn('Failed to load search hit context:', error);
        finish();
      },
    );
    return () => { cancelled = true; };
  }, [sessionId, changeReadingLocation, requestFocusMessage, t]);

  return { focusedMessageTarget, requestFocusMessage, readingLocation, resumeTimeline, jumpToSearchHit, previewStreamId };
}
