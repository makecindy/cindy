import { useTranslation } from 'react-i18next';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import type { BotGroupMemberView, BotGroupMention } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { chatGroupOwnedCompanionLabels } from '@cindy/maker-shared/botGroupPresentation';
import { BOT_GROUP_BOT_BROADCAST_LABELS, BOT_GROUP_HUMAN_BROADCAST_LABELS, matchesBotGroupMentionLabel, stripBotGroupMentionMarker } from '@cindy/maker-shared/botGroupMentions';
import { botGroupMemberDisplayName } from './BotGroupTimelineModel';

export { BOT_GROUP_BOT_BROADCAST_LABELS };

const key = (name: string) => `bots.groupChat.server.settings.${name}`;

export function botGroupMentionMember(label: string, members: readonly BotGroupMemberView[],
  mentions: BotGroupMention, allLabel: string, serverBacked = false): BotGroupMemberView | undefined {
  const name = stripBotGroupMentionMarker(label).trim();
  const fallback = serverBacked && !mentions.all && !mentions.allBots && mentions.botIds.length === 0;
  const broadcast = matchesBotGroupMentionLabel(`@${name}`, [allLabel, ...BOT_GROUP_HUMAN_BROADCAST_LABELS]);
  if ((mentions.all || fallback) && broadcast) return undefined;
  const botBroadcast = matchesBotGroupMentionLabel(`@${name}`, BOT_GROUP_BOT_BROADCAST_LABELS);
  if ((mentions.allBots || fallback) && botBroadcast) return undefined;
  const mentioned = new Set(mentions.botIds);
  const matches = members.filter((member) => (fallback || mentioned.has(member.botId))
    && [member.name, botGroupMemberDisplayName(member), member.nickname || member.displayName || member.name, ...chatGroupOwnedCompanionLabels(member)]
      .some((candidate) => candidate?.trim() === name));
  return matches.length === 1 ? matches[0] : undefined;
}

export function BotGroupMentionCard({ member, anchor, onPointerEnter, onPointerLeave }: {
  member: BotGroupMemberView | null;
  anchor: { left: number; top: number; width: number; height: number } | null;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const { t } = useTranslation();
  const open = Boolean(member && anchor);
  const role = member
    ? member.actorKind === 'bot' || (!member.actorKind && !member.role)
      ? member.ownerName ? t(key('companionOf'), { name: member.ownerName }) : null
      : t(key(member.role === 'owner' ? 'owner' : member.role === 'admin' ? 'admin' : member.role === 'guest' ? 'guest' : 'member'))
    : null;
  const status = !member || member.status === 'active' ? ''
    : member.status === 'paused' ? t('bots.groupChat.memberStatus.paused') : t('bots.groupChat.memberStatus.unavailable');
  const fullName = member?.nickname && member.displayName && member.nickname !== member.displayName ? member.displayName : null;
  const orgDetail = member && member.actorKind === 'human'
    ? (member.departmentPath || member.department || (member.nickname && member.orgName ? member.orgName : null))
    : null;
  return (
    <Popover open={open}>
      <PopoverAnchor asChild>
        <span aria-hidden className="pointer-events-none absolute"
          style={anchor ? { left: anchor.left, top: anchor.top, width: anchor.width, height: anchor.height } : { left: 0, top: 0 }} />
      </PopoverAnchor>
      {member ? (
        <PopoverContent side="bottom" align="start" sideOffset={6} data-bot-group-mention-card=""
          className="flex w-64 items-center gap-3 p-3"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}>
          <BotAvatar bot={member} size="md" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-14 font-medium leading-5 text-[var(--text-primary)]">{botGroupMemberDisplayName(member)}</span>
              {member.external ? <BotGroupExternalBadge /> : null}
            </span>
            {fullName ? <span className="truncate text-12 leading-4 text-[var(--text-secondary)]">{fullName}</span> : null}
            {orgDetail ? <span className="truncate text-12 leading-[1.333] text-[var(--text-secondary)]" title={orgDetail}>{orgDetail}</span> : null}
            {role || status ? (
              <span className="truncate text-12 leading-4 text-[var(--text-tertiary)]">{[role, status].filter(Boolean).join(' · ')}</span>
            ) : null}
          </span>
        </PopoverContent>
      ) : null}
    </Popover>
  );
}
