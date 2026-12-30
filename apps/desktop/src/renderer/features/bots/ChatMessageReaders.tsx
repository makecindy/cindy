import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, CheckCheck } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { BotAvatar } from './BotAvatar';
import type { BotGroupMemberView, BotGroupMessageReader, BotGroupMessageReaders } from '../../../shared/botGroupChat';

const key = (name: string) => `bots.groupChat.server.${name}`;
type State =
  | { status: 'idle' }
  | { status: 'loading'; readers: BotGroupMessageReaders | null }
  | { status: 'ready'; readers: BotGroupMessageReaders }
  | { status: 'failed' }
  | { status: 'too-large' }
  | { status: 'forbidden' };

function useMessageReaders(groupId: string | undefined, messageId: string, enabled: boolean) {
  const [state, setState] = useState<State>({ status: 'idle' });
  const latest = useRef(0);
  useEffect(() => () => { latest.current += 1; }, []);
  const load = useCallback(() => {
    if (!enabled || !groupId) return;
    const request = ++latest.current;
    const owner = getDataOwnerGeneration();
    const settle = (next: State) => { if (request === latest.current && isDataOwnerGenerationCurrent(owner)) setState(next); };
    setState(previous => ({
      status: 'loading',
      readers: (previous.status === 'ready' || previous.status === 'loading') && previous.readers?.messageId === messageId
        ? previous.readers : null,
    }));
    window.electronAPI.maker.chatServer.readers({ groupId, messageId }).then(
      result => settle(result.ok ? { status: 'ready', readers: result.readers }
        : { status: result.errorCode === 'GROUP_TOO_LARGE' ? 'too-large' : result.errorCode === 'MESSAGE_AUTHOR_REQUIRED' ? 'forbidden' : 'failed' }),
      () => settle({ status: 'failed' }),
    );
  }, [enabled, groupId, messageId]);
  const reset = useCallback(() => { latest.current += 1; setState({ status: 'idle' }); }, []);
  return { state, load, reset };
}

function readerIdentity(
  reader: Pick<BotGroupMessageReader, 'actorId' | 'name'> & { formerMember?: boolean },
  memberByActorId: ReadonlyMap<string, BotGroupMemberView> | undefined,
) {
  const member = memberByActorId?.get(reader.actorId);
  return {
    name: member?.name ?? reader.name,
    former: reader.formerMember ?? (!member && reader.name !== null),
    avatar: { name: member?.name ?? reader.name ?? '', avatar: member?.avatar ?? null, avatarUrl: member?.avatarUrl, avatarColor: member?.avatarColor ?? null },
  };
}

function ReaderRow({ reader, memberByActorId, muted = false }: {
  reader: Pick<BotGroupMessageReader, 'actorId' | 'name'> & { formerMember?: boolean };
  memberByActorId?: ReadonlyMap<string, BotGroupMemberView>;
  muted?: boolean;
}) {
  const { t } = useTranslation();
  const identity = readerIdentity(reader, memberByActorId);
  const name = identity.name === null ? t(key('readerUnknown')) : identity.former ? t(key('reactorFormer'), { name: identity.name }) : identity.name;
  return (
    <li className={cn('flex h-8 items-center gap-2 rounded-lg px-2 text-14', muted && 'text-[var(--text-secondary)]')}>
      <BotAvatar size="xs" bot={identity.avatar} />
      <span className="min-w-0 truncate">{name}</span>
    </li>
  );
}

function ReadersList({ state, members }: { state: State; members?: readonly BotGroupMemberView[] }) {
  const { t } = useTranslation();
  const memberByActorId = useMemo(
    () => (members?.length ? new Map(members.flatMap(member => (member.actorId ? [[member.actorId, member] as const] : []))) : undefined),
    [members],
  );
  const heading = 'px-2 pb-0.5 pt-1.5 text-12 font-medium text-[var(--text-tertiary)]';
  const note = (text: string) => <p role="status" className="px-2 py-1.5 text-13 text-[var(--text-tertiary)]">{text}</p>;
  if (state.status === 'too-large') return note(t(key('readersTooLarge')));
  if (state.status === 'failed') return note(t(key('readersFailed')));
  const readers = state.status === 'ready' || state.status === 'loading' ? state.readers : null;
  if (!readers) return note(t(key('readersLoading')));
  if (!readers.listed) {
    const relevant = readers.relevant;
    const hasRelevant = Boolean(relevant && (relevant.readers.length > 0 || relevant.unread.length > 0));
    if (!hasRelevant) {
      return (
        <div>
          <p className="px-2 pt-1.5 text-14 tabular-nums">{t(key('readersOfTotal'), { read: readers.readCount, total: readers.eligibleCount })}</p>
          {note(t(key(relevant ? 'readersRelevantNote' : 'readersTooLarge')))}
        </div>
      );
    }
    return (
      <div>
        <div className="border-b border-[var(--border-default)] px-2 pb-1.5 pt-1">
          <p className="text-14 font-medium tabular-nums text-[var(--text-primary)]">
            {t(key('readersOfTotal'), { read: readers.readCount, total: readers.eligibleCount })}
          </p>
          <p className="mt-0.5 text-12 text-[var(--text-tertiary)]">{t(key('readersRelevantNote'))}</p>
        </div>
        {relevant!.readers.length > 0 ? (
          <div>
            <h3 className={heading}>{t(key('readersHeading'))}</h3>
            <ul>{relevant!.readers.map(reader => <ReaderRow key={reader.actorId} reader={reader} memberByActorId={memberByActorId} />)}</ul>
          </div>
        ) : null}
        {relevant!.unread.length > 0 ? (
          <div>
            <h3 className={cn(heading, relevant!.readers.length > 0 && 'pt-2')}>{t(key('readersUnreadHeading'))}</h3>
            <ul>{relevant!.unread.map(reader => <ReaderRow key={reader.actorId} reader={reader} memberByActorId={memberByActorId} muted />)}</ul>
          </div>
        ) : null}
      </div>
    );
  }
  return readers.readers.length ? (
    <div>
      <h3 className={heading}>{t(key('readersHeading'))}</h3>
      <ul>{readers.readers.map(reader => <ReaderRow key={reader.actorId} reader={reader} memberByActorId={memberByActorId} />)}</ul>
    </div>
  ) : note(t(key('readersNone')));
}

const MARK_CLASS = 'absolute bottom-[12px] right-1.5 flex h-6 w-6 select-none items-center justify-center rounded-full';
const INLINE_MARK_CLASS = 'inline-flex h-6 w-6 shrink-0 select-none items-center justify-center rounded-full align-middle';

export function ChatReadReceipt({ groupId, messageId, read, members, interactive, placement = 'bubble-corner' }: {
  groupId: string | undefined; messageId: string; read: boolean; members?: readonly BotGroupMemberView[];
  interactive: boolean;
  placement?: 'bubble-corner' | 'inline';
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { state, load, reset } = useMessageReaders(groupId, messageId, interactive);
  const lastTarget = useRef({ groupId, messageId, read });
  useEffect(() => {
    const previous = lastTarget.current;
    if (previous.groupId === groupId && previous.messageId === messageId && previous.read === read) return;
    lastTarget.current = { groupId, messageId, read };
    if (open) load(); else reset();
  }, [groupId, messageId, read, open, load, reset]);
  const Icon = read ? CheckCheck : Check;
  const inline = placement === 'inline';
  const markClass = inline ? INLINE_MARK_CLASS : MARK_CLASS;
  const icon = (
    <Icon
      size={14}
      strokeWidth={2}
      aria-hidden
      className={cn(
        inline ? 'text-[var(--text-tertiary)]' : 'text-[var(--msg-user-text)]',
        inline ? (read ? 'opacity-90' : 'opacity-60') : (read ? 'opacity-50' : 'opacity-30'),
      )}
    />
  );
  if (!interactive || !groupId || state.status === 'forbidden') {
    return (
      <span {...{ [SHARE_EXCLUDE_ATTR]: '' }} role="img" data-testid="read-receipt" data-read={read}
        aria-label={t(key(read ? 'readStatusRead' : 'readStatusSent'))} className={markClass}>
        {icon}
      </span>
    );
  }
  const loaded = state.status === 'ready' ? state.readers : null;
  const label = !loaded ? t(key('readersView'))
    : !loaded.listed ? t(key('readersOfTotal'), { read: loaded.readCount, total: loaded.eligibleCount })
    : loaded.readers.length ? t(key('readersCount'), { count: loaded.readers.length }) : t(key('readersNone'));
  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); if (next) load(); }}>
      <Tip text={label}>
        <PopoverTrigger asChild>
          <button type="button" {...{ [SHARE_EXCLUDE_ATTR]: '' }} data-testid="read-receipt" data-read={read} aria-label={label}
            onClick={event => event.stopPropagation()}
            className={cn(markClass, 'cursor-pointer border-none bg-transparent p-0 outline-none transition-colors',
              'hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]')}>
            {icon}
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent align={inline ? 'start' : 'end'} collisionPadding={12} className="max-h-[min(360px,var(--radix-popover-content-available-height))] w-fit min-w-40 max-w-64 overflow-y-auto p-1.5" aria-label={label}>
        <ReadersList state={state} members={members} />
      </PopoverContent>
    </Popover>
  );
}
