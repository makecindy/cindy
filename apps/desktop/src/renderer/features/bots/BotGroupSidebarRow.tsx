import { themeDecorRowProps } from '@/themes/decorationHooks';
import { preloadBotGroupDetail } from './botGroupDetailCache';
import { preloadBotChatRoute } from './botRoutePreload';
import { companionDragProps } from './companionDragProps';
import {
  preventMiddleClickAutoscroll,
  type SidebarClickModifiers,
} from '@/lib/sidebarNewWindowActivation';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS, SIDEBAR_LIST_ROW_HEIGHT_CLASS } from '@/features/cc-agent/sidebar/listRowStyle';
import type { TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { TeammateRowStatus } from './TeammateStatusDot';
import { groupTeammateStatus } from './teammateRosterStatus';
import { useId, type KeyboardEventHandler, type MouseEventHandler, type ReactNode } from 'react';
import { Pin } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { RunningSparkle } from '@/components/icons/RunningSparkle';
import { cn } from '@/lib/utils';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import { canStopBotGroupWork, isOwnBotGroupSpeaker, type BotGroupSummary } from '../../../shared/botGroupChat';
import { BotGroupSidebarAvatar } from './BotGroupAvatars';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { isBotGroupLaneSession } from './botGroupLane';
import {
  botGroupNoticeKey,
  botGroupActivityAt,
  botGroupPreviewLine,
  botGroupSidebarPlanPreview,
  type BotGroupSidebarPlanPreview,
} from './botGroupPresentation';
import { botGroupMemberDisplayName } from './BotGroupTimelineModel';
import { botGroupUnreadCount } from './botReadState';
import { formatBotListTimestamp } from './botListDisplay';
import type { BotProfile } from './botStore';

function waitingLaneActivity(
  bot: BotProfile | undefined,
  groupId: string,
  islandActivity: ReadonlyMap<string, AgentIslandSessionActivity>,
): AgentIslandSessionActivity | undefined {
  if (!bot) return undefined;
  return bot.sessions
    .filter((session) => isBotGroupLaneSession(session) && (!session.groupId || session.groupId === groupId))
    .map((session) => islandActivity.get(session.id))
    .find((activity) => activity?.phase === 'needs-interaction');
}

export function BotGroupSidebarRow({
  group,
  bots,
  islandActivity,
  now,
  selected,
  pinned = false,
  statusOverride,
  trailingAction,
  onOpenGroup,
  onContextMenu,
  onKeyDown,
  children,
}: {
  group: BotGroupSummary;
  bots: readonly BotProfile[];
  islandActivity: ReadonlyMap<string, AgentIslandSessionActivity>;
  now: number;
  selected: boolean;
  pinned?: boolean;
  statusOverride?: TeammateStatus;
  trailingAction?: ReactNode;
  onOpenGroup: (groupId: string, event?: SidebarClickModifiers) => void;
  onContextMenu?: MouseEventHandler<HTMLButtonElement>;
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const subtitleId = useId();

  const previewText = (group: BotGroupSummary, plan: BotGroupSidebarPlanPreview | null): string => {
    if (plan?.kind === 'proposed') {
      return plan.organizerName
        ? t('bots.groupChat.sidebar.planProposed', { name: plan.organizerName })
        : t('bots.groupChat.sidebar.planProposedAnonymous');
    }
    if (plan?.kind === 'step-done') return t('bots.groupChat.sidebar.planStepDone', { name: plan.botName });
    if (plan?.kind === 'step-failed') return t('bots.groupChat.sidebar.planStepFailed', { name: plan.botName });
    if (plan?.kind === 'waiting') return t('bots.groupChat.sidebar.planWaitingAnonymous');
    const last = group.lastMessage;
    if (!last || (last.authorKind === 'system' && last.noticeCode === 'member-joined')) return t('bots.groupChat.sidebar.empty');
    if (last.authorKind === 'system') {
      const key = botGroupNoticeKey(last.noticeCode ?? null, false);
      return key ? t(key, { name: last.authorName }) : botGroupPreviewLine(last.preview);
    }
    if (last.threadShare) {
      return last.authorKind === 'user' && last.isSelf !== false
        ? t('bots.groupChat.sidebar.sharedReplyYou')
        : t('bots.groupChat.sidebar.sharedReply', { name: last.authorName.trim() });
    }
    const text = last.task
      ? `[${t('bots.groupChat.task.label')}] ${botGroupPreviewLine(last.preview)}`
      : botGroupPreviewLine(last.preview);
    if (last.authorKind === 'user' && last.isSelf !== false) return t('bots.groupChat.sidebar.previewYou', { text });
    if (last.authorName.trim()) {
      return t('bots.groupChat.sidebar.preview', { name: last.authorName.trim(), text });
    }
    return text;
  };

  const renderPreview = (plan: BotGroupSidebarPlanPreview | null, mutedClass: string): ReactNode => {
    const text = previewText(group, plan);
    return <span className={cn('min-w-0 flex-1 truncate text-12 leading-4', mutedClass)} title={text}>{text}</span>;
  };

  const ownRoundSpeakers = group.round?.speakers.filter((speaker) => isOwnBotGroupSpeaker(group, speaker));
  const ownSpeakingIds = ownRoundSpeakers
    ? ownRoundSpeakers.filter((speaker) => speaker.executionStatus !== 'queued').map((speaker) => speaker.botId)
    : group.serverBacked
      ? group.speakingBotIds.filter((botId) => canStopBotGroupWork(group.members.find((member) => member.botId === botId), false))
      : group.speakingBotIds;

  const renderSubtitle = (group: BotGroupSummary, mutedClass: string): ReactNode => {
    if (group.archived) return renderPreview(null, mutedClass);
    const waitingSpeakers = ownSpeakingIds
      .map((botId) => group.members.find((member) => member.botId === botId))
      .filter((member): member is BotGroupSummary['members'][number] => member !== undefined)
      .filter((member) => Boolean(waitingLaneActivity(bots.find((bot) => bot.id === member.botId), group.id, islandActivity)));
    if (waitingSpeakers.length > 0) {
      const names = waitingSpeakers.map(botGroupMemberDisplayName).join(t('bots.groupChat.memberSeparator'));
      return (
        <span
          data-testid="bot-group-running"
          className="flex min-w-0 flex-1 items-center gap-1 text-12 leading-4 text-[var(--status-bar-accent)]"
        >
          <span aria-hidden className="session-status-breathing inline-flex shrink-0">
            <RunningSparkle size={11} />
          </span>
          <span className="min-w-0 flex-1 truncate" title={names}>
            {names}{' '}{t('bots.groupChat.sidebar.waiting')}
          </span>
        </span>
      );
    }
    return renderPreview(botGroupSidebarPlanPreview(group), mutedClass);
  };

  const mutedClass = selected ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]';
  const unread = botGroupUnreadCount(group);
  const timestamp = formatBotListTimestamp(botGroupActivityAt(group), now, t);
  const isExternalGroup = group.conversationKind !== 'direct' && group.external === true;
  const rowLabel = isExternalGroup ? `${group.name}, ${t('bots.groupChat.externalBadge')}` : group.name;
  return (
    <div className="relative">
    <div
      data-bot-group-id={group.id}
      onMouseEnter={() => { if (!selected) preloadBotChatRoute('group'); }}
      onFocus={() => { if (!selected) preloadBotChatRoute('group'); }}
      onPointerDown={event => {
        if (!selected && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          const direct = group.conversationKind === 'direct';
          preloadBotChatRoute('group');
          if (group.serverBacked) void preloadBotGroupDetail(group.id, direct);
        }
      }}
      {...themeDecorRowProps(selected)}
      onMouseDown={preventMiddleClickAutoscroll}
      onClick={(event) => onOpenGroup(group.id, event)}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenGroup(group.id, event);
      }}
      className={cn(
        'group relative flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
        SIDEBAR_LIST_ROW_HEIGHT_CLASS,
        selected
          ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
          : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
      )}
    >
      <button type="button" {...companionDragProps(`/bots/groups/${encodeURIComponent(group.id)}`, group.name)} onContextMenu={onContextMenu} onKeyDown={onKeyDown} aria-label={rowLabel} aria-describedby={subtitleId} aria-current={selected ? 'page' : undefined}
        aria-haspopup={onContextMenu ? 'menu' : undefined}
        className="absolute inset-0 w-full rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />
      <span className="pointer-events-none relative flex shrink-0"><BotGroupSidebarAvatar members={group.members} group={group} />
      </span>
      <span className="pointer-events-none relative flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          {pinned ? (
            <Pin
              size={11}
              aria-label={t('bots.list.pinned')}
              className={cn('shrink-0', mutedClass)}
            />
          ) : null}
          <span className="min-w-0 truncate text-14 leading-5" data-theme-row-label="" title={group.name}>{group.name}</span>
          {isExternalGroup && <BotGroupExternalBadge />}
          {group.archived && <span className={cn('shrink-0 text-11 leading-4', mutedClass)}>{t('bots.archived')}</span>}
          <span
            data-teammate-timestamp
            className={cn(
              'ml-auto min-w-10 shrink-0 whitespace-nowrap text-right text-11 leading-4 tabular-nums',
              mutedClass,
            )}
          >
            {timestamp}
          </span>
        </span>
        <span id={subtitleId} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2">
          {renderSubtitle(group, mutedClass)}
          <span className={cn('flex min-h-4 items-center justify-end gap-1', trailingAction && 'pr-5')}>
            <TeammateRowStatus
              status={statusOverride ?? groupTeammateStatus(group, bots, islandActivity, unread > 0)}
              groupUnread={unread}
              mentioned={unread > 0 && group.serverUnread?.mentioned === true}
              inline
            />
          </span>
        </span>
      </span>
      {trailingAction ? (
        <span className="absolute right-2 bottom-2 z-10 flex items-center">{trailingAction}</span>
      ) : null}
    </div>
    {children}
    </div>
  );
}
