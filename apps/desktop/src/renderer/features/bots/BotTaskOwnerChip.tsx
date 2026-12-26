import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import type { Session } from '@/lib/ccAgent.types';
import { BotAvatar } from './BotAvatar';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { useSessionAttachedBot, useSessionDelegatingBot } from './botFollowScopes';
import { ensureBotProfilesLoaded } from './botStore';
import { CindyCatPawMark } from './CindyCatPawMark';

export function BotTaskOwnerChip({ session }: { session: Session }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  useEffect(() => {
    void ensureBotProfilesLoaded().catch(() => {});
  }, []);
  const delegatingBot = useSessionDelegatingBot(session);
  const attachedBot = useSessionAttachedBot(session);
  const bot = delegatingBot ?? attachedBot;
  if (!bot) return null;
  const label = delegatingBot
    ? t('bots.session.ownedByBot', { name: bot.name })
    : t('bots.workbench.ownedMark', { names: bot.name });
  const showPawMark = isLiveBlackCatAvatar(bot.avatar);
  const origin = session.createdBySession;
  const sourceTarget = parseSourceSessionTarget(origin?.sessionId);
  const botRoute = `/bots/${encodeURIComponent(bot.id)}`;
  const handleOpen = () => {
    if (
      origin?.messageClientId
      && sourceTarget
      && !sourceTarget.deviceId
      && !origin.deviceId
      && !session.deviceLinkDeviceId
    ) {
      navigate(botRoute, {
        state: {
          searchJump: {
            kind: 'conversation-search',
            sessionId: sourceTarget.sessionId,
            messageId: origin.messageClientId,
            messageIdKind: 'clientId',
            messageClientId: origin.messageClientId,
          },
        },
      });
      return;
    }
    navigate(botRoute);
  };
  return (
    <button
      type="button"
      onClick={handleOpen}
      aria-label={t('bots.session.backToBot', { name: bot.name })}
      title={t('bots.session.backToBot', { name: bot.name })}
      className="ml-1.5 inline-flex h-6 min-w-0 max-w-[200px] shrink items-center gap-1.5 rounded-full px-2 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      style={WINDOW_NO_DRAG_STYLE}
    >
      {showPawMark ? (
        <CindyCatPawMark size={14} className="text-current opacity-85" />
      ) : (
        <BotAvatar bot={bot} size="xs" />
      )}
      <span className="truncate">{label}</span>
    </button>
  );
}
