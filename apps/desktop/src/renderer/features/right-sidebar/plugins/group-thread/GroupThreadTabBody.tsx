import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { botTimelineDayStart } from '@cindy/maker-shared/botTimeline';
import type { BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { Spinner } from '@/components/ui/spinner';
import { Button } from '@/components/ui/button';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { chatErrorKey } from '@/features/bots/chatError';
import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import {
  emitBotGroupTimelineReveal,
  formatGroupThreadTabTitle,
  groupIdFromBotGroupSidebarSessionId,
  type GroupThreadListTabState,
  type GroupThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import { cachedBotGroupDetail, subscribeBotGroupDetail } from '@/features/bots/botGroupDetailCache';
import { botGroupApi } from '@/features/bots/botGroupStore';
import { botGroupErrorKey, collectBotGroupSharedReplies } from '@/features/bots/botGroupPresentation';
import { botGroupMemberDisplayName } from '@/features/bots/BotGroupTimelineModel';
import type { BotGroupLiveSpeaker } from '@/features/bots/BotGroupLiveStatus';
import { useBotGroupWorkTargets } from '@/features/bots/useBotGroupWorkTargets';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { GroupMaskProvider } from '@/features/bots/GroupMaskProvider';
import { ChatThreadPanel, type BotGroupSharedReplies } from '@/features/bots/ChatThreadPanel';
import { BotGroupViewSessionContext } from '@/features/bots/botGroupViewSessionContext';
import { GroupPluginTopicTab, useGroupPluginSummary } from '@/features/bots/GroupPluginShare';
import { ChatThreadListPanel } from '@/features/bots/ChatThreadListPanel';
import type { BotGroupDetail, BotGroupMessageView, BotGroupThreadSummary } from '../../../../../shared/botGroupChat';
import { closeTab } from '../../store';
import { openGroupThreadTab } from '../../lib/openTopicTab';
import type { TabKindBodyProps } from '../../types';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

type GroupDetailListener = (group: BotGroupDetail | null) => void;

const groupDetailReaders = new Map<string, ReturnType<typeof createGroupDetailReader>>();

function createGroupDetailReader(groupId: string, owner: ReturnType<typeof getDataOwnerGeneration>) {
  const listeners = new Map<GroupDetailListener, boolean>();
  let pending: boolean | undefined;
  let dirty = false;

  const reload = async (notification = false) => {
    if (!listeners.size || !isDataOwnerGenerationCurrent(owner)) return;
    const historical = [...listeners.values()].includes(true);
    if (pending !== undefined) {
      dirty ||= notification || (historical && !pending);
      return;
    }
    pending = historical;
    let group: BotGroupDetail | null = null;
    try {
      const result = await botGroupApi()?.getBotGroup(
        groupId, historical ? { includeHistoricalThreads: true } : undefined,
      );
      if (result?.ok && result.group) group = result.group;
    } catch {
      group = null;
    }
    if (isDataOwnerGenerationCurrent(owner)) {
      for (const [listener, wantsHistorical] of listeners) {
        if (!wantsHistorical || historical) listener(group);
      }
    }
    pending = undefined;
    if (dirty) {
      dirty = false;
      void reload();
    }
  };

  const unsubscribe = window.electronAPI?.maker?.onBotGroupChanged?.((payload, stamp) => {
    if (!isDataOwnerPushCurrent(stamp) || (payload.groupId && payload.groupId !== groupId)) return;
    const wantsHistorical = [...listeners.values()].includes(true);
    if (!wantsHistorical && !isSidebarTabWindow() && (payload.change === 'messages' || payload.change === 'attachments') && cachedBotGroupDetail(groupId, false)) {
      return;
    }
    void reload(true);
  });
  return { listeners, reload, dispose: () => unsubscribe?.() };
}

function useGroupDetailForTopicTab(groupId: string, includeHistoricalThreads: boolean, visible: boolean) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const key = JSON.stringify([ownerKey, groupId]);
  const [result, setResult] = useState<{ key: string; group: BotGroupDetail | null; failed: boolean }>();
  const reload = useCallback(() => groupDetailReaders.get(key)?.reload(), [key]);

  useEffect(() => {
    if (!groupId || !visible) return;
    const reader = groupDetailReaders.get(key) ?? createGroupDetailReader(groupId, owner);
    groupDetailReaders.set(key, reader);
    const listener: GroupDetailListener = (group) => {
      setResult(previous => ({ key, group: group ?? (previous?.key === key ? previous.group : null), failed: !group }));
    };
    reader.listeners.set(listener, includeHistoricalThreads);
    const unsubscribeCache = !includeHistoricalThreads
      ? subscribeBotGroupDetail(groupId, false, group => {
          setResult({ key, group, failed: false });
        })
      : undefined;
    if (includeHistoricalThreads || isSidebarTabWindow() || !cachedBotGroupDetail(groupId, false)) {
      void reader.reload();
    }
    return () => {
      unsubscribeCache?.();
      reader.listeners.delete(listener);
      if (!reader.listeners.size) {
        reader.dispose();
        groupDetailReaders.delete(key);
      }
    };
  }, [groupId, includeHistoricalThreads, key, owner, visible]);

  const current = result?.key === key ? result : undefined;
  return {
    group: current?.group ?? (groupId ? (cachedBotGroupDetail(groupId, false) ?? null) : null),
    failed: current?.failed ?? false,
    reload,
    ownerKey,
  };
}

function useTopicTimelineReveal(groupId: string, tabId: string) {
  const { t } = useTranslation();
  return useCallback((messageId: string) => {
    const navigate = window.electronAPI?.sidebarTabWindow?.navigateGroupTopic;
    if (isSidebarTabWindow() && navigate) {
      const unavailable = () => toast.info(t('bots.groupChat.server.thread.shareNotLoaded'));
      void navigate(tabId, { type: 'message', messageId }).then(sent => {
        if (!sent) unavailable();
      }, unavailable);
      return true;
    }
    return emitBotGroupTimelineReveal(groupId, messageId);
  }, [groupId, tabId, t]);
}

export function GroupThreadTabBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<GroupThreadTabState>) {
  const { t } = useTranslation();
  const groupId = state.groupId || groupIdFromBotGroupSidebarSessionId(ctx.sessionId) || '';
  const windowShown = useWindowShown();
  const visible = active && shellVisible && windowShown;
  const { group, failed, reload, ownerKey } = useGroupDetailForTopicTab(groupId, false, visible);
  const [stopping, setStopping] = useState(false);
  const workTargets = useBotGroupWorkTargets(group);
  const remoteDevices = useRemoteDevices();
  const timelineDay = useMemo(() => botTimelineDayStart(), []);

  const memberById = useMemo(
    () => new Map((group?.members ?? []).map((member) => [member.botId, member])),
    [group?.members],
  );

  const speakers = useMemo<BotGroupLiveSpeaker[]>(() => {
    if (!group || group.round.status !== 'running') return [];
    return group.round.speakers
      .filter((speaker) => speaker.threadRootId === state.rootId)
      .flatMap((speaker) => {
        const member = memberById.get(speaker.botId);
        if (!member) return [];
        const runsOn = speaker.executor;
        const deviceName =
          runsOn && !runsOn.here
            ? (remoteDevices.find((device) => device.deviceId === runsOn.deviceId)?.deviceName ?? '')
            : '';
        const target =
          (speaker.executionId ? workTargets.get(speaker.executionId) : undefined) ??
          (runsOn && !runsOn.here && runsOn.sessionId
            ? {
                sessionId: runsOn.sessionId,
                deviceId: runsOn.deviceId,
                deviceName,
                botId: speaker.botId,
              }
            : undefined);
        const displayName = botGroupMemberDisplayName(member);
        return [
          {
            ...speaker,
            isSelfRequested:
              speaker.isSelfRequested ?? (!group.serverBacked && !speaker.executionId),
            member,
            displayName,
            sessionId: speaker.sessionId || target?.sessionId || null,
            target,
            executor: runsOn
              ? {
                  deviceName,
                  ...(runsOn.here ? { here: true } : {}),
                  ...(runsOn.model ? { model: runsOn.model } : {}),
                }
              : undefined,
          },
        ];
      });
  }, [group, memberById, remoteDevices, state.rootId, workTargets]);

  const sharedReplies = useMemo<BotGroupSharedReplies>(
    () => collectBotGroupSharedReplies(group?.messages ?? [], state.rootId),
    [group?.messages, state.rootId],
  );

  const handleStop = useCallback(
    async (scope?: 'all') => {
      if (!groupId || stopping) return;
      setStopping(true);
      try {
        const api = botGroupApi();
        if (!api) return;
        const result = await (scope
          ? api.stopBotGroupRound(groupId, scope)
          : api.stopBotGroupRound(groupId));
        if (!result.ok) {
          toast.error(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.composer.stopFailed')));
        }
      } catch {
        toast.error(t('bots.groupChat.composer.stopFailed'));
      } finally {
        setStopping(false);
      }
    },
    [groupId, stopping, t],
  );

  const handleClose = useCallback(() => {
    void closeTab(ctx.sessionId, ctx.tabId).catch(() => undefined);
  }, [ctx.sessionId, ctx.tabId]);

  const handleRevealShare = useTopicTimelineReveal(groupId, ctx.tabId);
  const handleViewSession = useCallback((sessionId: string, deviceId?: string, messageClientId?: string) => {
    void window.electronAPI?.sidebarTabWindow?.navigateGroupTopic?.(ctx.tabId, {
      type: 'session', sessionId, deviceId, ...(messageClientId ? { messageClientId } : {}),
    }).catch(() => undefined);
  }, [ctx.tabId]);

  const selfDeviceId = useCompanionCloud().selfDeviceId;
  const handleViewEntry = useCallback((sessionId: string, deviceId: string, messageClientId?: string) => {
    if (speakers.some((speaker) => speaker.sessionId === sessionId && !speaker.target && speaker.executor && !speaker.executor.here)) return;
    if (deviceId !== 'local' && !selfDeviceId) return;
    handleViewSession(sessionId, deviceId === selfDeviceId ? 'local' : deviceId, messageClientId);
  }, [handleViewSession, selfDeviceId, speakers]);

  const { confirm } = useConfirmDialog();
  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      if (!groupId) return;
      const owner = getDataOwnerGeneration();
      const confirmed = await confirm({
        title: t('bots.groupChat.timeline.deleteMessageTitle'),
        description: t('bots.groupChat.timeline.deleteMessageHint'),
        confirmText: t('bots.groupChat.timeline.deleteMessage'),
        cancelText: t('bots.cancel'),
        confirmVariant: 'destructive',
      });
      if (!confirmed || !isDataOwnerGenerationCurrent(owner)) return;
      try {
        const result = await window.electronAPI?.maker?.chatServer?.manage?.({
          groupId,
          action: { type: 'deleteMessage', messageId },
        });
        if (!isDataOwnerGenerationCurrent(owner)) return;
        if (!result?.ok) {
          toast.error(t(result?.errorCode ? chatErrorKey(result.errorCode) : 'bots.groupChat.timeline.deleteMessageFailed'));
          return;
        }
        void reload();
      } catch {
        if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.timeline.deleteMessageFailed'));
      }
    },
    [confirm, groupId, reload, t],
  );

  const handleToggleLockTopic = useCallback(
    async (message: BotGroupMessageView) => {
      if (!groupId) return;
      const owner = getDataOwnerGeneration();
      try {
        const result = await window.electronAPI?.maker?.chatServer?.manage?.({
          groupId,
          action: { type: 'lockTopic', messageId: message.id, locked: !message.locked },
        });
        if (!isDataOwnerGenerationCurrent(owner)) return;
        if (!result?.ok) {
          toast.error(t(result?.errorCode ? chatErrorKey(result.errorCode) : 'bots.groupChat.timeline.lockTopicFailed'));
          return;
        }
        void reload();
      } catch {
        if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.timeline.lockTopicFailed'));
      }
    },
    [groupId, reload, t],
  );

  const handleRenameTopic = useCallback(
    async (message: BotGroupMessageView, title: string): Promise<boolean> => {
      if (!groupId) return false;
      const owner = getDataOwnerGeneration();
      try {
        const result = await window.electronAPI?.maker?.chatServer?.manage?.({
          groupId,
          action: { type: 'renameTopic', messageId: message.id, title },
        });
        if (!isDataOwnerGenerationCurrent(owner)) return false;
        if (!result?.ok) {
          toast.error(t(result?.errorCode ? chatErrorKey(result.errorCode) : 'bots.groupChat.timeline.renameTopicFailed'));
          return false;
        }
        void reload();
        return true;
      } catch {
        if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.timeline.renameTopicFailed'));
        return false;
      }
    },
    [groupId, reload, t],
  );

  const [resolvedRoot, setResolvedRoot] = useState<BotGroupMessageView | null>(null);
  const rootSummary = useGroupPluginSummary(
    resolvedRoot?.authorKind === 'user' && !resolvedRoot.deleted && !resolvedRoot.title?.trim() ? resolvedRoot.content : '',
  );
  const handleRootResolved = useCallback((root: BotGroupMessageView) => {
    setResolvedRoot(root);
  }, []);

  useEffect(() => {
    if (!resolvedRoot || resolvedRoot.id !== state.rootId) return;
    const summary = group?.threads?.find((item) => item.rootId === state.rootId);
    const nextTitle = formatGroupThreadTabTitle({
      root: rootSummary ? { ...resolvedRoot, content: rootSummary } : resolvedRoot,
      summary,
      members: group?.members,
      t,
    });
    if (nextTitle && nextTitle !== state.title) {
      ctx.patchState({ title: nextTitle });
    }
  }, [ctx, group?.members, group?.threads, resolvedRoot, rootSummary, state.rootId, state.title, t]);

  const [locatedInPanel, setLocatedInPanel] = useState<number>();
  const { focusMessageId, focusNonce, focusMentionNonce, consumedFocusNonce } = state;
  const focus = useMemo(() => {
    if (!focusMessageId || !focusNonce) return null;
    if (consumedFocusNonce === focusNonce && locatedInPanel !== focusNonce) return null;
    return {
      messageId: focusMessageId,
      nonce: focusNonce,
      personalMention: focusMentionNonce === focusNonce,
      onLocated: () => {
        setLocatedInPanel(focusNonce);
        ctx.patchState({ consumedFocusNonce: focusNonce });
      },
    };
  }, [ctx, locatedInPanel, focusMessageId, focusNonce, focusMentionNonce, consumedFocusNonce]);

  if (!groupId || !state.rootId) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-12 text-[var(--text-tertiary)]">
        {t('bots.groupChat.unavailableDescription')}
      </div>
    );
  }

  if (!group) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
        {failed ? (
          <>
            <p className="text-12 text-[var(--text-secondary)]">
              {t('bots.groupChat.loadFailedTitle')}
            </p>
            <Button variant="secondary" size="sm" onClick={() => void reload()}>
              {t('bots.retry')}
            </Button>
          </>
        ) : (
          <Spinner size={18} className="text-[var(--text-tertiary)]" />
        )}
      </div>
    );
  }

  const content = (
    <GroupMaskProvider key={`${group.id}:${ownerKey}`} groupId={group.id} visible={visible}>
      <BotGroupViewSessionContext.Provider value={isSidebarTabWindow() ? handleViewEntry : null}>
        <ChatThreadPanel
          key={`${group.id}:${state.rootId}:${ownerKey}`}
          embedded
          visible={visible}
          sidebarSessionId={isSidebarTabWindow() ? undefined : ctx.sessionId}
          timelineDay={timelineDay}
          group={group}
          rootId={state.rootId}
          speakers={speakers}
          onStop={(scope) => void handleStop(scope)}
          stopping={stopping}
          quoteSources={group.messages}
          focus={focus}
          sharedReplies={sharedReplies}
          onRevealShare={handleRevealShare}
          onDeleteMessage={(messageId) => void handleDeleteMessage(messageId)}
          onToggleLockTopic={(message) => void handleToggleLockTopic(message)}
          onRenameTopic={handleRenameTopic}
          onViewSession={isSidebarTabWindow() ? handleViewSession : undefined}
          onClose={handleClose}
          onRootResolved={handleRootResolved}
        />
      </BotGroupViewSessionContext.Provider>
    </GroupMaskProvider>
  );

  if (isSidebarWindow()) {
    return (
      <MemoryRouter initialEntries={[`/bots/groups/${encodeURIComponent(group.id)}`]}>
        <GroupPluginTopicTab.Provider value={ctx.tabId}>{content}</GroupPluginTopicTab.Provider>
      </MemoryRouter>
    );
  }
  return content;
}

export function GroupThreadListTabBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<GroupThreadListTabState>) {
  const { t } = useTranslation();
  const groupId = state.groupId || groupIdFromBotGroupSidebarSessionId(ctx.sessionId) || '';
  const windowShown = useWindowShown();
  const visible = active && shellVisible && windowShown;
  const { group, failed, reload, ownerKey } = useGroupDetailForTopicTab(groupId, true, visible);
  const filter: BotGroupThreadFilter = state.filter === 'all' ? 'all' : 'mine';

  const handleFilterChange = useCallback(
    (next: BotGroupThreadFilter) => {
      ctx.patchState({ groupId, filter: next });
    },
    [ctx, groupId],
  );

  const handleOpenThread = useCallback(
    (rootId: string, focusMessageId?: string, openedSummary?: BotGroupThreadSummary) => {
      const summary = openedSummary ?? group?.threads?.find((item) => item.rootId === rootId);
      const title = formatGroupThreadTabTitle({
        summary,
        members: group?.members,
        t,
      });
      void settleUserSidebarOpen(openGroupThreadTab({ groupId, rootId, focusMessageId, title }));
    },
    [group?.members, group?.threads, groupId, t],
  );

  const handleLocateRoot = useTopicTimelineReveal(groupId, ctx.tabId);

  const handleClose = useCallback(() => {
    void closeTab(ctx.sessionId, ctx.tabId).catch(() => undefined);
  }, [ctx.sessionId, ctx.tabId]);

  if (!groupId) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-12 text-[var(--text-tertiary)]">
        {t('bots.groupChat.unavailableDescription')}
      </div>
    );
  }

  if (!group) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
        {failed ? (
          <>
            <p className="text-12 text-[var(--text-secondary)]">
              {t('bots.groupChat.loadFailedTitle')}
            </p>
            <Button variant="secondary" size="sm" onClick={() => void reload()}>
              {t('bots.retry')}
            </Button>
          </>
        ) : (
          <Spinner size={18} className="text-[var(--text-tertiary)]" />
        )}
      </div>
    );
  }

  const content = (
    <ChatThreadListPanel
      key={`${group.id}:list:${ownerKey}`}
      embedded
      visible={visible}
      groupId={group.id}
      threads={group.threads ?? []}
      members={group.members}
      selfActorId={group.selfActorId}
      messages={group.messages}
      round={group.round}
      filter={filter}
      onFilterChange={handleFilterChange}
      syncing={group.threadsSyncing === true}
      serverIndexed={group.supportsGroupThreadIndex === true}
      historyRevision={group.historyRevision}
      threadReadSignature={group.threadReadSignature}
      threadMutationSignature={group.threadMutationSignature}
      onOpenThread={handleOpenThread}
      onLocateRoot={handleLocateRoot}
      onRefresh={() => void reload()}
      onClose={handleClose}
    />
  );

  if (isSidebarWindow()) {
    return (
      <MemoryRouter initialEntries={[`/bots/groups/${encodeURIComponent(group.id)}`]}>
        {content}
      </MemoryRouter>
    );
  }
  return content;
}
