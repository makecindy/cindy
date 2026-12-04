import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import {
  emitBotGroupTimelineReveal,
  formatTopicTabTitle,
  groupIdFromBotGroupSidebarSessionId,
  type GroupThreadListTabState,
  type GroupThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import { cachedBotGroupDetail } from '@/features/bots/botGroupDetailCache';
import { botGroupApi } from '@/features/bots/botGroupStore';
import { botGroupErrorKey } from '@/features/bots/botGroupPresentation';
import { botGroupMemberDisplayName } from '@/features/bots/BotGroupTimelineModel';
import type { BotGroupLiveSpeaker } from '@/features/bots/BotGroupLiveStatus';
import { useBotGroupWorkTargets } from '@/features/bots/useBotGroupWorkTargets';
import { GroupMaskProvider } from '@/features/bots/GroupMaskProvider';
import { ChatThreadPanel, type BotGroupSharedReplies } from '@/features/bots/ChatThreadPanel';
import { ChatThreadListPanel } from '@/features/bots/ChatThreadListPanel';
import type { BotGroupDetail, BotGroupMessageView } from '../../../../../shared/botGroupChat';
import { closeTab } from '../../store';
import { openGroupThreadTab } from '../../lib/openTopicTab';
import type { TabKindBodyProps } from '../../types';

/**
 * Self-contained group detail loader so topic tabs work identically inside the main
 * RightSidebar and when popped out into an independent SidebarTabWindow.
 *
 * Subscribes to `dataOwnerGeneration` because a newly spawned SidebarTabWindow renders
 * before `AuthProvider` finishes `initialize()` (generation 0 -> 1); without re-loading
 * and re-keying on owner generation, initial fetches are discarded as stale and the pop-out
 * window stays stuck loading.
 */
function useGroupDetailForTopicTab(groupId: string, includeHistoricalThreads: boolean) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const [group, setGroup] = useState<BotGroupDetail | null>(() =>
    groupId ? (cachedBotGroupDetail(groupId, false) ?? null) : null,
  );
  const [failed, setFailed] = useState(false);
  const loadVersionRef = useRef(0);

  const load = useCallback(
    async (withHistorical = includeHistoricalThreads) => {
      if (!groupId) return;
      const version = ++loadVersionRef.current;
      const readOwner = getDataOwnerGeneration();
      try {
        const api = botGroupApi();
        if (!api) {
          if (version === loadVersionRef.current && isDataOwnerGenerationCurrent(readOwner)) {
            setFailed(true);
          }
          return;
        }
        const result = await api.getBotGroup(
          groupId,
          withHistorical ? { includeHistoricalThreads: true } : undefined,
        );
        if (version !== loadVersionRef.current || !isDataOwnerGenerationCurrent(readOwner)) return;
        if (result.ok && result.group) {
          setGroup(result.group);
          setFailed(false);
        } else {
          setFailed(true);
        }
      } catch {
        if (version === loadVersionRef.current && isDataOwnerGenerationCurrent(readOwner)) {
          setFailed(true);
        }
      }
    },
    [groupId, includeHistoricalThreads],
  );

  useEffect(() => {
    setGroup(groupId ? (cachedBotGroupDetail(groupId, false) ?? null) : null);
    setFailed(false);
    if (!groupId) return;
    void load(includeHistoricalThreads);
    const unsubscribe = window.electronAPI?.maker?.onBotGroupChanged?.((payload, stamp) => {
      if (!isDataOwnerPushCurrent(stamp)) return;
      if (payload.groupId && payload.groupId !== groupId) return;
      void load(includeHistoricalThreads);
    });
    return () => {
      loadVersionRef.current += 1;
      unsubscribe?.();
    };
  }, [groupId, includeHistoricalThreads, load, ownerKey]);

  return { group, failed, reload: load, ownerKey };
}

export function GroupThreadTabBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<GroupThreadTabState>) {
  const { t } = useTranslation();
  const groupId = state.groupId || groupIdFromBotGroupSidebarSessionId(ctx.sessionId) || '';
  const { group, failed, reload, ownerKey } = useGroupDetailForTopicTab(groupId, false);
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
        const name = botGroupMemberDisplayName(member);
        const displayName = speaker.requesterName
          ? t('bots.groupChat.assistant.actingFor', { name, person: speaker.requesterName })
          : name;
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
  }, [group, memberById, remoteDevices, state.rootId, t, workTargets]);

  const sharedReplies = useMemo<BotGroupSharedReplies>(() => {
    const map = new Map<string, { messageId: string; bySelf: boolean }>();
    for (const message of group?.messages ?? []) {
      if (message.threadShare?.threadRootId === state.rootId && message.threadShare.messageId) {
        map.set(message.threadShare.messageId, {
          messageId: message.id,
          bySelf: message.isSelf !== false,
        });
      }
    }
    return map;
  }, [group?.messages, state.rootId]);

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
          toast.error(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.round.stopFailed')));
        }
      } catch {
        toast.error(t('bots.groupChat.round.stopFailed'));
      } finally {
        setStopping(false);
      }
    },
    [groupId, stopping, t],
  );

  const handleClose = useCallback(() => {
    void closeTab(ctx.sessionId, ctx.tabId).catch(() => undefined);
  }, [ctx.sessionId, ctx.tabId]);

  const handleRevealShare = useCallback(
    (messageId: string) => emitBotGroupTimelineReveal(groupId, messageId),
    [groupId],
  );

  const handleRootResolved = useCallback(
    (root: BotGroupMessageView) => {
      const nextTitle = formatTopicTabTitle(root.content);
      if (nextTitle && nextTitle !== state.title) {
        ctx.patchState({ title: nextTitle });
      }
    },
    [ctx, state.title],
  );

  const focus = useMemo(
    () =>
      state.focusMessageId && state.focusNonce
        ? { messageId: state.focusMessageId, nonce: state.focusNonce }
        : null,
    [state.focusMessageId, state.focusNonce],
  );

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
            <Button variant="secondary" size="sm" onClick={() => void reload(false)}>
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
    <GroupMaskProvider key={`${group.id}:${ownerKey}`} groupId={group.id}>
      <ChatThreadPanel
        key={`${group.id}:${state.rootId}:${ownerKey}`}
        embedded
        visible={Boolean(active && shellVisible)}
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
        onClose={handleClose}
        onRootResolved={handleRootResolved}
      />
    </GroupMaskProvider>
  );

  // Pop-out sidebar windows do not mount a React Router; ChatThreadPanel's
  // progress strip calls useNavigate(), so supply an isolated MemoryRouter.
  if (isSidebarWindow()) {
    return (
      <MemoryRouter initialEntries={[`/bots/groups/${encodeURIComponent(group.id)}`]}>
        {content}
      </MemoryRouter>
    );
  }
  return content;
}

export function GroupThreadListTabBody({
  state,
  ctx,
}: TabKindBodyProps<GroupThreadListTabState>) {
  const { t } = useTranslation();
  const groupId = state.groupId || groupIdFromBotGroupSidebarSessionId(ctx.sessionId) || '';
  const { group, failed, reload, ownerKey } = useGroupDetailForTopicTab(groupId, true);
  const filter: BotGroupThreadFilter = state.filter === 'all' ? 'all' : 'mine';

  const handleFilterChange = useCallback(
    (next: BotGroupThreadFilter) => {
      ctx.patchState({ groupId, filter: next });
    },
    [ctx, groupId],
  );

  const handleOpenThread = useCallback(
    (rootId: string, focusMessageId?: string) => {
      const summary = group?.threads?.find((item) => item.rootId === rootId);
      const title = formatTopicTabTitle(summary?.rootText);
      void openGroupThreadTab({ groupId, rootId, focusMessageId, title });
    },
    [group?.threads, groupId],
  );

  const handleLocateRoot = useCallback(
    (rootId: string) => {
      emitBotGroupTimelineReveal(groupId, rootId);
    },
    [groupId],
  );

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
            <Button variant="secondary" size="sm" onClick={() => void reload(true)}>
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
    <GroupMaskProvider key={`${group.id}:${ownerKey}`} groupId={group.id}>
      <ChatThreadListPanel
        key={`${group.id}:list:${ownerKey}`}
        embedded
        groupId={group.id}
        threads={group.threads ?? []}
        members={group.members}
        filter={filter}
        onFilterChange={handleFilterChange}
        syncing={group.threadsSyncing === true}
        onOpenThread={handleOpenThread}
        onLocateRoot={handleLocateRoot}
        onRefresh={() => void reload(true)}
        onClose={handleClose}
      />
    </GroupMaskProvider>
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
