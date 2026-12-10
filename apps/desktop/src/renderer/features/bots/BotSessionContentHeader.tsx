import { useCallback, useMemo } from 'react';
import { Settings2 } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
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
import { sameCompanionActivity } from './animated-avatar/companionPortraitRuntime';
import { BotChatContentActions } from './BotChatContentActions';
import { BotGlanceButton } from './BotGlancePopover';
import { preloadBotSettingsDrawer } from './botRoutePreload';
import { useBotProfiles } from './botStore';
import { useCompanionCloud } from './companionCloudStore';
import { localCompanionAvatarActivity, remoteCompanionAvatarActivity } from './teammateRosterStatus';
import { useRemoteBots } from './useRemoteBots';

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
  rightSidebarHost,
}: {
  bot: BotChatIdentity;
  rightSidebarHost?: RightSidebarHostBridge | null;
}) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
  const cloud = useCompanionCloud();
  const homeKnown =
    cloud.enabled &&
    cloud.actors.some((actor) => actor.externalId === bot.id && !!actor.homeDeviceId);
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 text-[hsl(var(--titlebar-icon))]">
      {bot.canonicalChat && !bot.deviceId ? <BotAddToGroupMenu botId={bot.id} /> : null}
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
  const remoteBots = useRemoteBots();
  const profile = useMemo(
    () => (bot.deviceId ? null : profiles.find((candidate) => candidate.id === bot.id) ?? null),
    [bot.deviceId, bot.id, profiles],
  );
  const remote = useMemo(
    () => (bot.deviceId
      ? remoteBots.find((candidate) => candidate.id === bot.id && candidate.deviceId === bot.deviceId) ?? null
      : null),
    [bot.deviceId, bot.id, remoteBots],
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
  const localActivity = useAgentIslandActivitySelection(select, sameCompanionActivity);
  const remoteActivity = useMemo(
    () => (remote ? remoteCompanionAvatarActivity(remote) : null),
    [remote],
  );
  return bot.deviceId ? remoteActivity : localActivity;
}

export function BotSessionContentHeader({
  bot,
  showActions = true,
  rightSidebarHost,
}: {
  bot: BotChatIdentity;
  showActions?: boolean;
  rightSidebarHost?: RightSidebarHostBridge | null;
}) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
  const activity = useHeaderCompanionActivity(bot);
  return (
    <div
      data-testid="bot-session-content-header"
      className="flex h-full w-full min-w-0 items-center gap-2 pr-2"
    >
      <button
        type="button"
        onClick={openSettings}
        onMouseEnter={preloadBotSettingsDrawer}
        onFocus={preloadBotSettingsDrawer}
        title={bot.deviceName || t('bots.settings')}
        className="flex min-w-0 items-center gap-2 rounded-full px-2 py-1 text-13 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
        style={WINDOW_NO_DRAG_STYLE}
      >
        <BotAvatar
          bot={bot}
          size="xs"
          motion={{ ownerKey: companionAvatarOwnerKey(bot), activity, animateWhenIdle: true }}
        />
        <span className="min-w-0 truncate">{bot.name}</span>
      </button>
      {showActions && <BotSessionActions bot={bot} rightSidebarHost={rightSidebarHost} />}
    </div>
  );
}

export function BotSessionContentHeaderRegistration(props: { bot: BotChatIdentity }) {
  const { bot } = props;
  const rightSidebarHost = useRightSidebarHost();
  const actionsInContent = window.electronAPI?.platform === 'win32';
  useRegisterContentHeader(useMemo(
    () => (
      <BotSessionContentHeader
        bot={bot}
        showActions={!actionsInContent}
        rightSidebarHost={rightSidebarHost}
      />
    ),
    [bot, actionsInContent, rightSidebarHost],
  ));
  return actionsInContent ? (
    <BotChatContentActions>
      <BotSessionActions bot={bot} rightSidebarHost={rightSidebarHost} />
    </BotChatContentActions>
  ) : null;
}
