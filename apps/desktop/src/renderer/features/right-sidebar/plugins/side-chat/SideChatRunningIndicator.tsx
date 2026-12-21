import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { MessagesSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { getRemoteSessionActivity, subscribeRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { getSideChatLinks, subscribe } from '../../store';
import type { SideChatState } from './state';

function useSideChatsRunning(chats: readonly SideChatState[]): boolean {
  const readRunning = useCallback(() => chats.some(({ sessionId, deviceId }) => {
    if (!sessionId) return false;
    if (deviceId) return getRemoteSessionActivity(sessionId, deviceId)?.phase === 'running';
    const status = makerChatStore.getRunningSnapshot().get(sessionId);
    return status?.isRunning === true && !(
      status.hasPendingPermission || status.hasPendingAskUser || status.hasPendingPlanReview
      || status.hasPendingPluginSetup || status.hasActionableInputHandoff
      || makerChatStore.hasPendingIssueConfirm(sessionId)
    );
  }), [chats]);
  const subscribeRunning = useCallback((onChange: () => void) => {
    const stopLocal = chats.some((chat) => chat.sessionId && !chat.deviceId)
      ? makerChatStore.subscribeAll(onChange)
      : undefined;
    const stopRemote = chats.some((chat) => chat.sessionId && chat.deviceId)
      ? subscribeRemoteSessionActivity((deviceId, sessionId) => {
          if (chats.some((chat) => chat.deviceId && (!deviceId || chat.deviceId === deviceId)
            && (!sessionId || chat.sessionId === sessionId))) onChange();
        })
      : undefined;
    return () => {
      stopLocal?.();
      stopRemote?.();
    };
  }, [chats]);
  return useSyncExternalStore(subscribeRunning, readRunning, readRunning);
}

function RunningIcon({ label }: { label: string }) {
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 text-[var(--status-bar-accent)]">
      <MessagesSquare size={13} aria-hidden="true" />
    </span>
  );
}

export function SideChatTabIcon({ state }: { state: SideChatState }) {
  const { t } = useTranslation();
  const { sessionId, deviceId } = state;
  const chats = useMemo(() => [{ sessionId, deviceId }], [sessionId, deviceId]);
  const running = useSideChatsRunning(chats);
  return running
    ? <RunningIcon label={t('ccAgent.sidebar.status.running')} />
    : <MessagesSquare size={13} aria-hidden="true" />;
}

export function ParentSideChatRunningIndicator({ sessionId, deviceId }: {
  sessionId: string;
  deviceId?: string | null;
}) {
  const { t } = useTranslation();
  const subscribeLinks = useCallback((onChange: () => void) => subscribe((changedId) => {
    if (changedId === sessionId) onChange();
  }), [sessionId]);
  const readLinks = useCallback(() => getSideChatLinks(sessionId), [sessionId]);
  const links = useSyncExternalStore(subscribeLinks, readLinks, readLinks);
  const chats = useMemo(() => links.filter((chat) => chat.deviceId === (deviceId ?? null)), [links, deviceId]);
  const running = useSideChatsRunning(chats);
  return running
    ? <RunningIcon label={`${t('chat.sideChat.title')} · ${t('ccAgent.sidebar.status.running')}`} />
    : null;
}
