import { Suspense, lazy, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Bot, ChevronDown, ChevronLeft, ChevronRight, Link2, Plus, UserPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { menuSkipAttrs } from '@/components/ui/menu-row';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { BotGroupSummary, ChatServerApi } from '../../../shared/botGroupChat';
import { BotAvatar, type BotAvatarProps } from './BotAvatar';
import { ChatInviteDialog } from './ChatInviteDialog';
import { chatErrorKey } from './chatError';
import { refreshBotGroups } from './botGroupStore';
import { useBotProfiles } from './botStore';
import { cloudRemoteBots, withoutShadowedBots } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';
import { remoteBotKey } from './remoteBotRoster';
import { useRemoteBotsSnapshot } from './remoteBotsSnapshot';

const key = (name: string) => `bots.groupChat.server.settings.${name}`;
const BotRosterView = lazy(() => import('./BotRosterView').then(module => ({ default: module.BotRosterView })));
const api = () => window.electronAPI.maker.chatServer;
const SEARCH_FROM = 7;
const ROW_HEIGHT = 32;

type OwnedBot = Extract<Awaited<ReturnType<ChatServerApi['ownedBots']>>, { ok: true }>['bots'][number];
type OwnedBots = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; bots: OwnedBot[] };

export function ChatGroupInviteMenu({ group, variant, consumeAutoOpen }: {
  group: Pick<BotGroupSummary, 'id' | 'members' | 'canInvite' | 'canInviteBots' | 'joinScope' | 'joinVerification' | 'supportsJoinControl'>;
  variant: 'pill' | 'icon';
  consumeAutoOpen?: () => boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'root' | 'bots'>('root');
  const [query, setQuery] = useState('');
  const [owned, setOwned] = useState<OwnedBots>({ status: 'loading' });
  const [dialog, setDialog] = useState<'link' | 'create' | null>(null);
  const adding = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const didAutoOpen = useRef(false);
  useEffect(() => {
    if (didAutoOpen.current || !consumeAutoOpen?.()) return;
    didAutoOpen.current = true;
    setOpen(true);
  }, [consumeAutoOpen]);

  useEffect(() => {
    if (!open) return;
    let stale = false;
    const generation = getDataOwnerGeneration();
    setOwned({ status: 'loading' });
    void api().ownedBots().then(result => {
      if (!stale && isDataOwnerGenerationCurrent(generation)) setOwned(result.ok ? { status: 'ready', bots: result.bots } : { status: 'failed' });
    }).catch(() => { if (!stale) setOwned({ status: 'failed' }); });
    return () => { stale = true; };
  }, [open, group.id]);

  const addable = useMemo(() => owned.status === 'ready'
    ? owned.bots.filter(bot => !group.members.some(member => member.actorId === bot.actorId)) : [], [owned, group.members]);
  const needle = query.trim().toLocaleLowerCase();
  const shown = useMemo(() => needle ? addable.filter(bot => bot.name.toLocaleLowerCase().includes(needle)) : addable, [addable, needle]);

  const reset = () => { setView('root'); setQuery(''); };
  async function add(bot: OwnedBot) {
    if (adding.current) return;
    adding.current = true;
    const generation = getDataOwnerGeneration();
    try {
      const result = await api().manage({ groupId: group.id, action: { type: 'member', actorId: bot.actorId, action: 'invite' } });
      if (!isDataOwnerGenerationCurrent(generation)) return;
      if (!result.ok) { toast.error(t(chatErrorKey(result.errorCode))); return; }
      refreshBotGroups();
      toast.success(t(key('inviteBotsAdded'), { name: bot.name }));
    } catch {
      if (isDataOwnerGenerationCurrent(generation)) toast.error(t(chatErrorKey('REQUEST_FAILED')));
    } finally { adding.current = false; }
  }
  function searchKeys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      list.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    }
    event.stopPropagation();
  }

  const canInviteBots = group.canInviteBots !== false;
  const selfExternal = group.members.some(member => member.isSelf && member.external === true);
  const label = t(key('inviteEntry'));
  const triggerButton = variant === 'pill'
    ? <Button ref={trigger} variant="secondary" size="sm" compact data-testid="chat-group-invite" className="ml-auto gap-1.5 pl-2.5 pr-2 data-[state=open]:[--button-face-border:var(--focus-ring-soft)]">
      <UserPlus size={14} aria-hidden />{label}<ChevronDown size={14} aria-hidden className="text-[var(--text-tertiary)]" />
    </Button>
    : <button ref={trigger} type="button" aria-label={label} data-testid="chat-group-invite" style={WINDOW_NO_DRAG_STYLE}
      className="cindy-button-frame flex h-8 w-8 shrink-0 items-center justify-center rounded-full outline-none transition-colors enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--surface-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] data-[state=open]:[--button-face-bg:var(--surface-hover)] data-[state=open]:text-[var(--text-primary)]">
      <UserPlus size={16} aria-hidden />
    </button>;

  return <>
    <DropdownMenu open={open} onOpenChange={next => { setOpen(next); if (!next) reset(); }}>
      {variant === 'icon' ? <DropdownMenuTrigger asChild><Tip text={label}>{triggerButton}</Tip></DropdownMenuTrigger>
        : <DropdownMenuTrigger asChild>{triggerButton}</DropdownMenuTrigger>}
      <DropdownMenuContent align="end" sideOffset={6} className="w-72 p-1.5" data-testid="chat-group-invite-menu"
        onEscapeKeyDown={event => { if (view === 'bots') { event.preventDefault(); reset(); } }}
        onCloseAutoFocus={event => { if (dialog) event.preventDefault(); }}>
        <div key={view} className="animate-fade-in">
          {view === 'root' ? <>
            <DropdownMenuItem disabled={!group.canInvite} onSelect={() => setDialog('link')}
              className={cn('items-start gap-2.5', !group.canInvite && 'text-[var(--text-tertiary)] data-[disabled]:opacity-100')}>
              <Link2 size={16} aria-hidden className={cn('mt-0.5 shrink-0', group.canInvite ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{t(key('inviteFriendsItem'))}</span>
                <span className={cn('text-12 font-normal leading-[1.42] [text-wrap:pretty]', group.canInvite ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')}>
                  {t(key(group.canInvite ? 'inviteFriendsItemHint' : 'inviteFriendsLocked'))}</span>
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!canInviteBots} className={cn('items-start gap-2.5', !canInviteBots && 'text-[var(--text-tertiary)] data-[disabled]:opacity-100')}
              onSelect={event => { event.preventDefault(); if (canInviteBots) setView('bots'); }}>
              <Bot size={16} aria-hidden className={cn('mt-0.5 shrink-0', canInviteBots ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{t(key('inviteBotsItem'))}</span>
                <span className={cn('text-12 font-normal leading-[1.42] [text-wrap:pretty]', canInviteBots ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')}>
                  {t(key(canInviteBots ? 'inviteBotsItemHint' : selfExternal ? 'inviteBotsLockedExternal' : 'inviteBotsLocked'))}
                </span>
              </span>
              {canInviteBots && <ChevronRight size={14} aria-hidden className="shrink-0 self-center text-[var(--text-tertiary)]" />}
            </DropdownMenuItem>
          </> : <>
            <DropdownMenuItem className="gap-2.5 font-medium" onSelect={event => { event.preventDefault(); reset(); }}>
              <ChevronLeft size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
              {t(key('inviteBotsItem'))}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {owned.status === 'loading' && <div className="flex justify-center py-3 text-[var(--text-tertiary)]" role="status"><Spinner size={16} /></div>}
            {owned.status === 'failed' && <p role="alert" className="px-2 py-2 text-13 leading-[1.54] text-[var(--text-secondary)]">{t(chatErrorKey('REQUEST_FAILED'))}</p>}
            {owned.status === 'ready' && (owned.bots.length === 0 ? <>
              <DropdownMenuLabel className="text-13">{t(key('noTeammates'))}</DropdownMenuLabel>
              <DropdownMenuItem className="gap-2.5" onSelect={() => setDialog('create')}>
                <Plus size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />{t(key('createTeammate'))}
              </DropdownMenuItem>
            </> : addable.length === 0
              ? <p className="px-2 py-2 text-13 leading-[1.54] text-[var(--text-secondary)]">{t(key('inviteBotsAllIn'))}</p>
              : <>
                {addable.length >= SEARCH_FROM && <div {...menuSkipAttrs} className="mx-0.5 mb-1.5 mt-0.5">
                  <SearchInput surface="panel" autoFocus value={query} onChange={setQuery} placeholder={t(key('searchTeammates'))} aria-label={t(key('searchTeammates'))}
                    onKeyDown={searchKeys} />
                </div>}
                {shown.length === 0
                  ? <p className="px-2 py-2 text-13 leading-[1.54] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{t(key('inviteBotsNoMatch'), { query: query.trim() })}</p>
                  : <InviteBotList listRef={list} bots={shown} onAdd={bot => void add(bot)} />}
                {addable.length >= SEARCH_FROM && !needle && <div className="mt-1 border-t border-[var(--cmd-palette-border)] px-2 pb-0.5 pt-1.5 text-12 leading-[1.33] tabular-nums text-[var(--text-tertiary)]">
                  {t(key('inviteBotsCount'), { count: addable.length })}</div>}
              </>)}
          </>}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
    {dialog === 'link' && <ChatInviteDialog groupId={group.id} members={group.members}
      joinScope={group.supportsJoinControl ? group.joinScope : undefined}
      joinVerification={group.supportsJoinControl ? group.joinVerification : undefined}
      onClose={() => { setDialog(null); trigger.current?.focus(); }} />}
    {dialog === 'create' && <Suspense fallback={null}><BotRosterView restoreFocus={() => trigger.current?.focus()} onClose={() => setDialog(null)} /></Suspense>}
  </>;
}

function InviteBotList({ bots, onAdd, listRef }: {
  bots: readonly OwnedBot[];
  onAdd: (bot: OwnedBot) => void;
  listRef: RefObject<HTMLDivElement | null>;
}) {
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  const remoteBots = useRemoteBotsSnapshot();
  const authDeviceId = useCurrentAuthDeviceId();
  const selfDeviceId = cloud.selfDeviceId ?? authDeviceId;
  const local = useMemo(() => new Map(withoutShadowedBots(profiles, cloud).map(bot => [bot.id, bot])), [profiles, cloud]);
  const remote = useMemo(() => new Map(cloudRemoteBots(cloud, remoteBots).map(bot => [remoteBotKey(bot), bot])), [cloud, remoteBots]);
  function avatarFor(bot: OwnedBot) {
    const deviceId = bot.homeDeviceId && bot.homeDeviceId !== selfDeviceId ? bot.homeDeviceId : undefined;
    const id = bot.botId ?? '';
    const profile: BotAvatarProps['bot'] | undefined = deviceId ? remote.get(remoteBotKey({ id, deviceId })) : local.get(id);
    return { name: bot.name, deviceId, avatar: profile?.avatar || bot.avatar, avatarColor: profile?.avatarColor, avatarUrl: profile?.avatarUrl };
  }
  const virtualizer = useVirtualizer({
    count: bots.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
    getItemKey: index => bots[index].actorId,
    initialRect: { width: 276, height: 296 },
  });
  return <div ref={listRef} className="max-h-[296px] overflow-y-auto overscroll-contain" data-testid="chat-group-invite-bots">
    <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map(item => {
        const bot = bots[item.index];
        return <DropdownMenuItem key={item.key} className="absolute left-0 top-0 w-full gap-2.5" style={{ transform: `translateY(${item.start}px)` }}
          onSelect={() => onAdd(bot)}>
          <BotAvatar bot={avatarFor(bot)} size="xs" />
          <span className="min-w-0 flex-1 truncate">{bot.name}</span>
        </DropdownMenuItem>;
      })}
    </div>
  </div>;
}
