import { useMemo, useState } from 'react';
import { createBotGroupMemberSearch } from '@cindy/maker-shared/botGroupMemberSearch';
import { canMentionBotGroupMember, sortBotGroupMembers } from '@cindy/maker-shared/botGroupPresentation';
import { AtSign, Copy, MoreHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SearchInput } from '@/components/ui/search-input';
import { toast } from '@/lib/toast';
import type { BotGroupMemberView, BotGroupSummary } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { botGroupMemberDisplayName } from './BotGroupTimelineModel';
import { SETTINGS_DIVIDER, SETTINGS_HINT, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';

const key = (name: string) => `bots.groupChat.server.settings.${name}`;
const shared = (name: string) => `bots.groupChat.settings.${name}`;
export const ACCESS_LABELS = { none: key('accessNone'), chat: key('accessChat'), tools: key('accessTools') } as const;
const OWNED_ACCESS_HINTS = {
  none: key('accessNoneHint'),
  chat: key('ownedMemberAccessChatHint'),
  tools: key('ownedMemberAccessToolsHint'),
} as const;
const MEMBER_ACCESS_HINTS = {
  none: key('memberAccessNoneHint'),
  chat: key('memberAccessChatHint'),
  tools: key('memberAccessToolsHint'),
} as const;

export interface MemberActions {
  mention?(member: BotGroupMemberView): void;
  access(member: BotGroupMemberView): void;
  role(member: BotGroupMemberView): void;
  transfer(member: BotGroupMemberView): void;
  remove(member: BotGroupMemberView): void;
}

export function ChatGroupMembersTab({ group, owner, manager, busy, actions }: {
  group: BotGroupSummary; owner: boolean; manager: boolean; busy: boolean; actions: MemberActions;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const orderedMembers = useMemo(() => sortBotGroupMembers(group.members), [group.members]);
  const searchMembers = useMemo(() => createBotGroupMemberSearch(orderedMembers, botGroupMemberDisplayName), [orderedMembers]);
  const shown = useMemo(() => searchMembers(query), [searchMembers, query]);
  return <>
    <SearchInput value={query} onChange={setQuery} placeholder={t(key('searchMembers'))} aria-label={t(key('searchMembers'))} />
    <SettingsSection title={t(shared('members'))} count={shown.length} testId="chat-group-members">
      {shown.length
        ? <SettingsCard>{shown.map(member => <MemberRow key={member.actorId ?? member.botId} member={member} group={group}
          owner={owner} manager={manager} busy={busy} actions={actions} />)}</SettingsCard>
        : <p className={`py-4 text-center [overflow-wrap:anywhere] ${SETTINGS_HINT}`}>{t(key('membersNoMatch'), { query: query.trim() })}</p>}
    </SettingsSection>
  </>;
}

function MemberRow({ member, group, owner, manager, busy, actions }: {
  member: BotGroupMemberView; group: BotGroupSummary; owner: boolean; manager: boolean; busy: boolean; actions: MemberActions;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [contextPoint, setContextPoint] = useState<{ x: number; y: number } | null>(null);
  const name = botGroupMemberDisplayName(member);
  const bot = member.actorKind === 'bot';
  const paused = bot && member.status === 'paused';
  const mine = bot && member.isOwned === true && member.assistant !== true;
  const assistant = member.assistant === true;
  const manageable = manager && !assistant && !member.isSelf && !!member.actorId && (owner || member.role !== 'owner');
  const transferable = owner && !!member.actorId && member.actorKind === 'human' && member.role !== 'owner';
  const menuable = !group.dissolvedAt && (manageable || transferable || (mine && !!member.actorId));
  const mentionable = Boolean(actions.mention) && canMentionBotGroupMember(member, {
    assistantEnabled: group.assistantEnabled === true,
    readOnly: Boolean(group.archived || group.dissolvedAt),
  });
  const mentionLabel = t('bots.groupChat.mention.memberAction', { name });
  const copyName = () => {
    if (name && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(name).then(
        () => toast.success(t('chat.messageActionBar.copied')),
        () => undefined,
      );
    }
  };
  const guestAccess = member.guestAccess ?? 'chat';
  const accessHint = bot && !assistant && !paused
    ? (mine ? t(OWNED_ACCESS_HINTS[guestAccess], { name: member.name }) : t(MEMBER_ACCESS_HINTS[guestAccess]))
    : null;
  const orgInfo = !bot
    ? (member.departmentPath || member.department || (member.nickname && member.orgName ? member.orgName : null))
    : null;
  const botOwner = bot && !assistant ? member.ownerName?.trim() : '';
  const hint = assistant ? t(key('assistantHint')) : bot
    ? `${botOwner ? t(key('companionOf'), { name: botOwner }) : t(key('teammateTag'))} · ${t(paused ? key('paused') : ACCESS_LABELS[member.guestAccess ?? 'chat'])}`
    : [t(key(member.role ?? 'member')), orgInfo].filter(Boolean).join(' · ');
  const avatarNode = <BotAvatar bot={member} size="sm" className={paused ? 'h-8 w-8 opacity-60' : 'h-8 w-8'} />;
  const titleText = mentionable ? (
    <button
      type="button"
      aria-label={mentionLabel}
      disabled={busy}
      onClick={() => actions.mention!(member)}
      className="min-w-0 cursor-pointer truncate rounded-lg text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-default disabled:no-underline"
    >
      {name}
    </button>
  ) : name;
  return <div
    className={SETTINGS_DIVIDER}
    onContextMenu={menuable || mentionable ? event => {
      event.preventDefault();
      if (menuable) setOpen(true);
      else setContextPoint({ x: event.clientX, y: event.clientY });
    } : undefined}
  >
    <SettingsRow
      media
      lead={mentionable ? (
        <button
          type="button"
          aria-label={mentionLabel}
          disabled={busy}
          onClick={() => actions.mention!(member)}
          className="inline-flex shrink-0 cursor-pointer rounded-full outline-none transition-opacity duration-[var(--motion-fast)] hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-default"
        >
          {avatarNode}
        </button>
      ) : avatarNode}
      title={member.external ? <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5"><span>{titleText}</span><BotGroupExternalBadge /></span> : titleText}
      tag={member.isSelf ? t(key('you')) : undefined}
      hint={accessHint ? (
        <span className="flex flex-col gap-0.5">
          <span>{hint}</span>
          <span>{accessHint}</span>
        </span>
      ) : hint}
      trailing={menuable ? <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label={name} data-testid="chat-group-member-menu" disabled={busy}
            className="-mr-1.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] data-[state=open]:bg-[var(--surface-hover)]">
            <MoreHorizontal size={16} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-48">
          {mentionable && <>
            <DropdownMenuItem onSelect={() => actions.mention!(member)}>
              <span className="min-w-0 truncate">{mentionLabel}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>}
          {mine && <DropdownMenuItem onSelect={() => actions.access(member)}>{t(key('accessMenu'))}</DropdownMenuItem>}
          {manageable && <DropdownMenuItem onSelect={() => actions.role(member)}>{t(key(member.role === 'admin' ? 'removeAdmin' : 'makeAdmin'))}</DropdownMenuItem>}
          {transferable && <DropdownMenuItem onSelect={() => actions.transfer(member)}>{t(key('transfer'))}</DropdownMenuItem>}
          {(manageable || (mine && !!member.actorId)) && <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="danger" onSelect={() => actions.remove(member)}>{t(shared('remove'))}</DropdownMenuItem>
          </>}
        </DropdownMenuContent>
      </DropdownMenu> : undefined} />
    {!menuable && mentionable ? (
      <DropdownMenu open={Boolean(contextPoint)} onOpenChange={next => { if (!next) setContextPoint(null); }}>
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden="true"
            className="pointer-events-none fixed h-0 w-0"
            style={{ left: contextPoint?.x ?? 0, top: contextPoint?.y ?? 0 }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-44">
          <DropdownMenuItem aria-label={mentionLabel} onSelect={() => { setContextPoint(null); actions.mention!(member); }}>
            <AtSign size={14} aria-hidden className="mr-2 shrink-0" />
            <span className="min-w-0 truncate">{name}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { setContextPoint(null); copyName(); }}>
            <Copy size={14} aria-hidden className="mr-2 shrink-0" />
            <span className="min-w-0 truncate">{t('bots.groupChat.mention.copyName')}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null}
  </div>;
}
