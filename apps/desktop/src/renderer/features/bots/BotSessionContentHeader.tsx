import { useCallback, useEffect, useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { companionPresenceKey, useIsCompanionVisibleInSidebar } from './companionSidebarVisibility';
import { LiveCompanionAvatar } from './LiveCompanionAvatar';
import { useRemoteBots } from './useRemoteBots';
import { MessagesSquare, Settings2 } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { CountBadge } from '@/components/ui/badge';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import {
  useRightSidebarHost,
  type RightSidebarHostBridge,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { useAgentIslandActivitySelection } from '@/state/agentIslandActivity';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import { useRegisterContentHeader } from '../feature-context';
import { BotAddToGroupMenu } from './BotAddToGroupMenu';
import { BotAvatar } from './BotAvatar';
import {
  companionAvatarOwnerKey,
  type CompanionAvatarActivity,
} from './animated-avatar/companionAvatarState';
import { companionPortraitHubKey, sameCompanionActivity } from './animated-avatar/companionPortraitRuntime';
import { RemoteCompanionAvatar } from './animated-avatar/RemoteCompanionAvatar';
import { BotChatContentActions } from './BotChatContentActions';
import { BotGlanceButton } from './BotGlancePopover';
import { preloadBotSettingsDrawer } from './botRoutePreload';
import { useBotProfiles } from './botStore';
import { useCompanionCloud } from './companionCloudStore';
import { botTopicUnreadCount } from './botTopicUnread';
import { BotDmPinnedTopics } from './BotDmPinnedTopics';
import type { BotDmPinnedTopicsValue } from './pinnedDmTopicSource';
import { useRemoteTopicUnreadCount } from './remoteBotsSnapshot';
import { useBotDmThreads } from './botDmThreadsContext';
import { localCompanionAvatarActivity } from './teammateRosterStatus';
import { PartnerTaskDoneVisit } from './PartnerTaskDoneVisit';

export interface BotChatIdentity {
  id: string;
  templateId?: string;
  deviceId?: string;
  deviceName?: string;
  sessionId?: string | null;
  name: string;
  avatar?: string | null;
  avatarColor?: string | null;
  canonicalChat?: boolean;
  dmThread?: boolean;
}

function useOpenBotSettings() {
  const navigate = useNavigate();
  const location = useLocation();
  return () => {
    const search = new URLSearchParams(location.search);
    search.set('settings', '1');
    navigate(`${location.pathname}?${search.toString()}`);
  };
}

function BotSessionActions({
  bot,
  toggleIndex,
  rightSidebarHost,
}: {
  bot: BotChatIdentity;
  toggleIndex?: () => void;
  rightSidebarHost?: RightSidebarHostBridge | null;
}) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
  const cloud = useCompanionCloud();
  const profile = useBotProfiles().find((candidate) => candidate.id === bot.id);
  const remoteTopicUnread = useRemoteTopicUnreadCount(bot.deviceId, bot.id) ?? 0;
  const topicUnread = !toggleIndex ? 0 : bot.deviceId ? remoteTopicUnread : profile ? botTopicUnreadCount(profile) : 0;
  const topicsLabel = t('bots.groupChat.server.thread.openIndex');
  const homeKnown =
    cloud.enabled &&
    cloud.actors.some((actor) => actor.externalId === bot.id && !!actor.homeDeviceId);
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 text-[hsl(var(--titlebar-icon))]">
      {toggleIndex && <ChromeIconButton tooltip={topicsLabel}
        aria-label={topicUnread > 0 ? `${topicsLabel} · ${t('sidebar.teammateUnreadMessageCount', { count: topicUnread })}` : topicsLabel}
        className="relative" style={WINDOW_NO_DRAG_STYLE} onClick={toggleIndex}>
        <MessagesSquare size={15} aria-hidden />
        <CountBadge count={topicUnread} tone="unread"
          className="pointer-events-none absolute -top-1.5 left-[11px] h-3.5 min-w-3.5 px-[3px]" />
      </ChromeIconButton>}
      {bot.canonicalChat ? <BotAddToGroupMenu botId={bot.id} deviceId={bot.deviceId} name={bot.name} /> : null}
      {bot.sessionId ? (
        <BotGlanceButton bot={bot} cloudHome={homeKnown} rightSidebarHost={rightSidebarHost} />
      ) : null}
      <ChromeIconButton
        tooltip={t('bots.settings')}
        onClick={openSettings}
        onMouseEnter={preloadBotSettingsDrawer}
        onFocus={preloadBotSettingsDrawer}
        aria-label={t('bots.settings')}
        className="shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        style={WINDOW_NO_DRAG_STYLE}
      >
        <Settings2 size={15} aria-hidden />
      </ChromeIconButton>
    </div>
  );
}

function useHeaderCompanionActivity(bot: BotChatIdentity): CompanionAvatarActivity | null {
  const profiles = useBotProfiles();
  const profile = useMemo(
    () => (bot.deviceId ? null : profiles.find((candidate) => candidate.id === bot.id) ?? null),
    [bot.deviceId, bot.id, profiles],
  );
  const select = useCallback(
    (activities: ReadonlyMap<string, AgentIslandSessionActivity>) => {
      if (bot.deviceId) return null;
      return profile
        ? localCompanionAvatarActivity(profile, activities)
        : activities.get(bot.sessionId ?? '') ?? null;
    },
    [bot.deviceId, bot.sessionId, profile],
  );
  return useAgentIslandActivitySelection(select, sameCompanionActivity);
}

export function BotSessionContentHeader({
  bot,
  showActions = true,
  toggleIndex,
  pinned,
  openRootClientId,
  rightSidebarHost,
}: {
  bot: BotChatIdentity;
  showActions?: boolean;
  toggleIndex?: () => void;
  pinned?: BotDmPinnedTopicsValue;
  openRootClientId?: string | null;
  rightSidebarHost?: RightSidebarHostBridge | null;
}) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
  const activity = useHeaderCompanionActivity(bot);
  const remoteSession = bot.deviceId && bot.sessionId
    ? {
        deviceId: bot.deviceId,
        sessionId: bot.sessionId,
        ownerId: bot.id,
        hubKey: companionPortraitHubKey(companionAvatarOwnerKey(bot), bot.sessionId),
      }
    : null;
  const localProfiles = useBotProfiles();
  const remoteBots = useRemoteBots();
  const effectiveBot = useMemo<BotChatIdentity>(() => {
    const live = bot.deviceId
      ? remoteBots.find((candidate) => candidate.id === bot.id && candidate.deviceId === bot.deviceId)
      : localProfiles.find((candidate) => candidate.id === bot.id);
    if (!live) return bot;
    return {
      ...bot,
      name: live.name || bot.name,
      avatar: live.avatar !== undefined ? live.avatar : bot.avatar,
      avatarColor: live.avatarColor !== undefined ? live.avatarColor : bot.avatarColor,
    };
  }, [bot, localProfiles, remoteBots]);

  const isLiveCat = isLiveBlackCatAvatar(effectiveBot.avatar);
  const presenceKey = isLiveCat ? companionPresenceKey(effectiveBot.id, effectiveBot.deviceId) : undefined;
  const visibleInSidebar = useIsCompanionVisibleInSidebar(presenceKey);
  const showHeaderAvatar = !isLiveCat || !visibleInSidebar;

  const [headerCatMounted, setHeaderCatMounted] = useState(showHeaderAvatar);
  useEffect(() => {
    if (!isLiveCat) {
      setHeaderCatMounted(true);
      return;
    }
    if (showHeaderAvatar) {
      setHeaderCatMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setHeaderCatMounted(false), 210);
    return () => window.clearTimeout(timer);
  }, [isLiveCat, showHeaderAvatar]);

  return (
    <div
      data-testid="bot-session-content-header"
      className={cn("flex h-full w-full min-w-0 items-center pr-2", isLiveCat ? "gap-1" : "gap-2")}
    >
      {isLiveCat ? (
        <span
          data-testid="header-live-cat-slot"
          data-visible={showHeaderAvatar ? 'true' : 'false'}
          aria-hidden={!showHeaderAvatar || undefined}
          className={cn(
            'flex h-9 shrink-0 items-center overflow-hidden transition-[width,opacity,transform,padding] duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
            showHeaderAvatar
              ? 'w-[36px] translate-x-0 scale-100 pl-1 opacity-100'
              : 'pointer-events-none w-0 -translate-x-3 scale-75 pl-0 opacity-0',
          )}
          style={WINDOW_NO_DRAG_STYLE}
        >
          {showHeaderAvatar ? (
            <LiveCompanionAvatar bot={effectiveBot} size="sm" />
          ) : headerCatMounted ? (
            <BotAvatar bot={effectiveBot} size="sm" />
          ) : null}
        </span>
      ) : null}
      <button
        type="button"
        onClick={openSettings}
        onMouseEnter={preloadBotSettingsDrawer}
        onFocus={preloadBotSettingsDrawer}
        title={effectiveBot.deviceName || t('bots.settings')}
        className="flex min-w-0 items-center gap-2 rounded-full px-2 py-1 text-13 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
        style={WINDOW_NO_DRAG_STYLE}
      >
        {isLiveCat ? null : remoteSession ? (
          <RemoteCompanionAvatar
            deviceId={remoteSession.deviceId}
            sessionId={remoteSession.sessionId}
            ownerId={remoteSession.ownerId}
            name={effectiveBot.name}
            avatar={effectiveBot.avatar ?? null}
            avatarColor={effectiveBot.avatarColor ?? null}
            ownerKey={remoteSession.hubKey}
            size="xs"
            animateWhenIdle
          />
        ) : (
          <BotAvatar
            bot={effectiveBot}
            size="xs"
            motion={{ ownerKey: companionAvatarOwnerKey(bot), activity, animateWhenIdle: true }}
          />
        )}
        <span className="min-w-0 truncate">{effectiveBot.name}</span>
      </button>
      {pinned && pinned.topics.length > 0 && <BotDmPinnedTopics pinned={pinned} openRootClientId={openRootClientId} />}
      {showActions && <BotSessionActions bot={effectiveBot} toggleIndex={toggleIndex} rightSidebarHost={rightSidebarHost} />}
    </div>
  );
}

export function BotSessionContentHeaderRegistration(props: { bot: BotChatIdentity }) {
  const { bot } = props;
  const threads = useBotDmThreads();
  const toggleIndex = threads?.toggleIndex;
  const pinned = threads?.pinned;
  const openRootClientId = threads?.openRootClientId;
  const rightSidebarHost = useRightSidebarHost();
  const actionsInContent = window.electronAPI?.platform === 'win32';
  useRegisterContentHeader(useMemo(
    () => (
      <BotSessionContentHeader
        bot={bot}
        showActions={!actionsInContent}
        toggleIndex={toggleIndex}
        pinned={pinned}
        openRootClientId={openRootClientId}
        rightSidebarHost={rightSidebarHost}
      />
    ),
    [bot, actionsInContent, openRootClientId, pinned, rightSidebarHost, toggleIndex],
  ));
  return <>
    <PartnerTaskDoneVisit bot={bot} />
    {actionsInContent && <BotChatContentActions>
      <BotSessionActions bot={bot} toggleIndex={toggleIndex} rightSidebarHost={rightSidebarHost} />
    </BotChatContentActions>}
  </>;
}
