/**
 * The ContentHeader lockup for a teammate's canonical chat.
 *
 * A Bot chat is not a task the user manages, so it does not get the task header
 * (rename / pin / archive / export …). It gets what an IM conversation gets: who
 * you are talking to, and the way into their settings. Two entrances, both
 * leading to the same place — the name/avatar lockup itself, and the gear at the
 * right end of the bar — because "click the name" is the discoverable one and
 * "the gear is on the right" is the learned one. Every teammate with a live main
 * task (this computer's or another computer's) also gets the 近况 popover here —
 * where it runs (and switching computers), the user's todos and its outputs —
 * plus, for local teammates, the IM-style "add people" entry that turns this chat
 * into a group or brings the teammate into one.
 */
import { useMemo } from 'react';
import { MessagesSquare, Settings2 } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { useRegisterContentHeader } from '../feature-context';
import { BotAddToGroupMenu } from './BotAddToGroupMenu';
import { BotAvatar } from './BotAvatar';
import { BotChatContentActions } from './BotChatContentActions';
import { BotGlanceButton } from './BotGlancePopover';
import { preloadBotSettingsDrawer } from './botRoutePreload';
import { useCompanionCloud } from './companionCloudStore';
import { useBotDmThreads } from './botDmThreadsContext';

export interface BotChatIdentity {
  id: string;
  templateId?: string;
  deviceId?: string;
  deviceName?: string;
  /** 伙伴主任务的 session id(本机或那台电脑上的);有它才有近况入口。名册里尚未就绪时为 null。 */
  sessionId?: string | null;
  name: string;
  avatar?: string | null;
  avatarColor?: string | null;
  /** Only the teammate's own canonical private chat (not channel routes or read-only history) can start a group. */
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

function BotSessionActions({ bot, toggleIndex }: { bot: BotChatIdentity; toggleIndex?: () => void }) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
  const cloud = useCompanionCloud();
  // A cloud companion is one teammate wherever it runs: 近况 names its main computer and
  // switches it, instead of listing per-computer copies (the older Cindy device picker).
  const homeKnown =
    cloud.enabled &&
    cloud.actors.some((actor) => actor.externalId === bot.id && !!actor.homeDeviceId);
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 text-[hsl(var(--titlebar-icon))]">
      {toggleIndex && <ChromeIconButton tooltip={t('bots.groupChat.server.thread.openIndex')}
        aria-label={t('bots.groupChat.server.thread.openIndex')} style={WINDOW_NO_DRAG_STYLE} onClick={toggleIndex}>
        <MessagesSquare size={15} aria-hidden />
      </ChromeIconButton>}
      {bot.canonicalChat && !bot.deviceId ? <BotAddToGroupMenu botId={bot.id} /> : null}
      {bot.sessionId ? <BotGlanceButton bot={bot} cloudHome={homeKnown} /> : null}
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

export function BotSessionContentHeader({ bot, showActions = true, toggleIndex }: { bot: BotChatIdentity; showActions?: boolean; toggleIndex?: () => void }) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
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
        <BotAvatar bot={bot} size="xs" />
        <span className="min-w-0 truncate">{bot.name}</span>
      </button>
      {showActions && <BotSessionActions bot={bot} toggleIndex={toggleIndex} />}
    </div>
  );
}

/**
 * Registration wrapper — same contract as `SessionContentHeaderRegistration`:
 * mounting registers, unmounting clears, and only the route-owning chat instance
 * renders it. On Windows this wrapper also renders the actions in the chat body.
 */
export function BotSessionContentHeaderRegistration(props: { bot: BotChatIdentity }) {
  const { bot } = props;
  const toggleIndex = useBotDmThreads()?.toggleIndex;
  const actionsInContent = window.electronAPI?.platform === 'win32';
  useRegisterContentHeader(useMemo(
    () => <BotSessionContentHeader bot={bot} showActions={!actionsInContent} toggleIndex={toggleIndex} />,
    [bot, actionsInContent, toggleIndex],
  ));
  return actionsInContent ? <BotChatContentActions><BotSessionActions bot={bot} toggleIndex={toggleIndex} /></BotChatContentActions> : null;
}
