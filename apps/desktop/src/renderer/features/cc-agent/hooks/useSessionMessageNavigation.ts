import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ConversationSearchJump } from '../../../../shared/conversationSearchJump';
import { hasChatTaskFocusTarget, subscribeChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { createLogger } from '@/lib/logger';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { canFocusWithoutJumpLoad } from '@/lib/searchJumpTargeting';
import { toast } from '@/lib/toast';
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
  locateCloudMessage?: (cloudId: string, createdAtMs?: number | null) => Promise<string | null>,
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
            changeReadingLocation(result.location);
            requestFocusMessage(clientId);
          })
          .catch(() => { if (current()) toast.error(t('ccAgent.search.jumpFailed')); });
        return;
      }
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
          changeReadingLocation(null);
          requestFocusMessage(clientId);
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
    if (jump.messageClientId.startsWith('cloud-history:')) {
      if (!locateCloudMessage) {
        finish();
        return;
      }
      const cloudId = jump.messageClientId.slice('cloud-history:'.length);
      const createdMs = jump.createdAt ? Date.parse(jump.createdAt) : Number.NaN;
      void locateCloudMessage(cloudId, Number.isFinite(createdMs) ? createdMs : null).then(
        clientId => finish(clientId ?? undefined),
        error => {
          if (cancelled) return;
          if (generation === searchGeneration.current) log.warn('Failed to locate cloud search hit:', error);
          finish();
        },
      );
      return () => { cancelled = true; };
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
  }, [sessionId, changeReadingLocation, requestFocusMessage, t, locateCloudMessage]);

  return {
    focusedMessageTarget,
    requestFocusMessage,
    readingLocation,
    resumeTimeline,
    exitReadingLocation,
    locateNavRailTarget,
    jumpToSearchHit,
  };
}
