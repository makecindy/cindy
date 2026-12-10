import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { AtSign, ArrowUpRight, ChevronRight, CircleAlert, MessagesSquare, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import * as dataOwnerGeneration from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import {
  isBotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupFailureAlert,
  type BotGroupMemberView,
  type BotGroupThreadSummary,
} from '../../../shared/botGroupChat';
import { formatBotGroupThreadRootTitle } from '@cindy/maker-shared/botGroupPresentation';
import { BotAvatar } from './BotAvatar';
import type { GroupMaskMention } from './groupMaskPresentation';

const key = (name: string) => `bots.groupChat.server.thread.${name}`;
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

interface SessionDismissal {
  threads: ReadonlyMap<string, number>;
  mentions: ReadonlySet<string>;
  readError: boolean;
}

interface RetainedAttention {
  failures: readonly BotGroupFailureAlert[];
  mentions: readonly GroupMaskMention[];
  visited: ReadonlySet<string>;
}

type AttentionKind = 'failure' | 'mention' | 'thread';

interface AttentionSegment {
  kind: AttentionKind;
  count: number;
  label: string;
  icon: ReactNode;
}

const EMPTY_DISMISSAL: SessionDismissal = { threads: new Map(), mentions: new Set(), readError: false };
const MAX_SESSION_DISMISSALS = 200;
const sessionDismissals = new Map<string, SessionDismissal>();

try {
  dataOwnerGeneration.subscribeDataOwnerGeneration?.(() => { sessionDismissals.clear(); });
} catch {
}

function sessionScopeKey(groupId?: string): string | null {
  if (!groupId) return null;
  try {
    const owner = dataOwnerGeneration.getDataOwnerGeneration?.()?.dataOwnerId || '__session__';
    return `${owner}\0${groupId}`;
  } catch {
    return `__session__\0${groupId}`;
  }
}

function writeSessionDismissal(scope: string | null, next: SessionDismissal): void {
  if (!scope) return;
  sessionDismissals.delete(scope);
  sessionDismissals.set(scope, next);
  if (sessionDismissals.size > MAX_SESSION_DISMISSALS) {
    const oldest = sessionDismissals.keys().next().value;
    if (oldest !== undefined) sessionDismissals.delete(oldest);
  }
}

export function botGroupHintThreads(threads: readonly BotGroupThreadSummary[], openRootId: string | null) {
  return threads.filter(thread => thread.rootId !== openRootId && thread.unread.count > 0 && (thread.unread.mentioned || thread.following === true));
}

const seenThreads = (threads: readonly BotGroupThreadSummary[]) => new Map(threads.map(thread => [thread.rootId, thread.unread.latest ?? 0]));
const stripLeadingAt = (text: string) => text.replace(/^@\s*/, '');

function mergeUnique<T>(primary: readonly T[], secondary: readonly T[], idOf: (item: T) => string): readonly T[] {
  if (!secondary.length) return primary;
  if (!primary.length) return secondary;
  const seen = new Set(primary.map(idOf));
  return [...primary, ...secondary.filter(item => !seen.has(idOf(item)))];
}

export function MentionRow({ entry, onLocate, unread = true }: { entry: GroupMaskMention; onLocate: () => void; unread?: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const replyId = useId();
  return (
    <div className="border-b border-[var(--border-default)] px-2 py-1.5 last:border-b-0">
      <div className="flex min-h-6 items-center gap-2 text-12">
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span className={cn('break-words text-[var(--text-primary)]', unread ? 'font-medium' : 'text-[var(--text-secondary)]')}>{entry.authorName}</span>
          <span className="text-11 text-[var(--text-tertiary)]">
            {t(`bots.groupChat.mask.catchup.${entry.threadRootId ? 'thread' : 'main'}`)}
          </span>
        </span>
        {entry.reply && <button type="button" data-mention-reply={entry.messageId} aria-expanded={expanded} aria-controls={replyId}
          onClick={() => setExpanded(value => !value)}
          className={cn('flex min-h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]', FOCUS)}>
          <span>{t('bots.groupChat.mask.catchup.answered')}</span>
          <ChevronRight size={12} aria-hidden className={cn('shrink-0 transition-transform duration-[var(--motion-fast)]', expanded && 'rotate-90')} />
        </button>}
      </div>
      <button type="button" data-mention-message={entry.messageId} onClick={onLocate}
        className={cn('group -mx-1.5 mt-0.5 flex min-h-7 w-[calc(100%+12px)] items-start gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[var(--surface-hover)]', FOCUS)}>
        <span className={cn('line-clamp-2 min-w-0 flex-1 break-words text-13 leading-snug', unread ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}>{entry.text}</span>
        <ArrowUpRight size={13} aria-hidden className="mt-0.5 shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)] group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-[var(--text-primary)]" />
      </button>
      {entry.reply && <div id={replyId} hidden={!expanded} className="mb-1 mt-1.5 space-y-1 border-l border-[var(--border-default)] py-1 pl-3">
        <div className="flex items-center gap-1.5 text-12 font-medium text-[var(--text-secondary)]">
          <BotAvatar bot={entry.reply.companion} size="xs" /><span>{entry.reply.companion.name}</span>
        </div>
        <p className="whitespace-pre-wrap break-words text-12 leading-snug text-[var(--text-secondary)]">{entry.reply.text}</p>
      </div>}
    </div>
  );
}

function FailureRow({
  entry,
  member,
  onLocate,
  unread = true,
}: {
  entry: BotGroupFailureAlert;
  member?: BotGroupMemberView;
  onLocate: () => void;
  unread?: boolean;
}) {
  const { t } = useTranslation();
  const publicReason = readBotGroupRuntimeFailureReason(entry.code, entry.reason);
  const code = isBotGroupRuntimeFailureCode(entry.code) ? entry.code : 'RUNTIME_ERROR';
  const summary = t(
    publicReason ? `bots.groupChat.notice.runtimeFailureReason.${publicReason}` : `bots.groupChat.notice.runtimeFailure.${code}`,
    { name: entry.botName },
  ).split('\n')[0] ?? '';
  return (
    <button
      type="button"
      data-failure-alert={entry.key}
      onClick={onLocate}
      className={cn(
        'group flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors duration-[var(--motion-fast)]',
        'hover:bg-[var(--surface-hover)] active:opacity-85',
        FOCUS,
      )}
    >
      <span className="mt-0.5 flex shrink-0 items-center justify-center">
        {member ? (
          <BotAvatar bot={member} size="xs" />
        ) : (
          <CircleAlert size={14} aria-hidden className="text-[var(--card-status-error)]" />
        )}
      </span>
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex items-center gap-1.5 text-12 leading-[1.333]">
          {entry.botName ? (
            <span className={cn('truncate', unread ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}>{entry.botName}</span>
          ) : null}
          {entry.threadRootId !== undefined ? (
            <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
              {entry.botName ? <span aria-hidden className="mr-1">·</span> : null}
              {t(`bots.groupChat.mask.catchup.${entry.threadRootId ? 'thread' : 'main'}`)}
            </span>
          ) : null}
        </span>
        <span className="line-clamp-2 block break-words text-12 leading-relaxed text-[var(--text-secondary)]">
          {summary}
        </span>
      </span>
      <ArrowUpRight
        size={13}
        aria-hidden
        className="mt-0.5 shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)] group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-[var(--text-primary)]"
      />
    </button>
  );
}

function HintSection({ title, displayTitle = title, icon, count, children, testId }: {
  title: string; displayTitle?: string; icon?: ReactNode; count: number; children: ReactNode; testId?: string;
}) {
  return <section data-testid={testId} aria-label={title} className="min-w-0 py-1">
    <header className="flex items-center gap-1.5 px-2 py-1 text-12 text-[var(--text-secondary)]">
      {icon && <span aria-hidden className="inline-flex shrink-0 items-center">{icon}</span>}
      <h3 className="font-medium text-[var(--text-primary)]">{displayTitle}</h3>
      {count > 0 && <span className="tabular-nums text-[var(--text-tertiary)]">{count}</span>}
    </header>
    {children}
  </section>;
}

export function BotGroupThreadHint({
  groupId,
  members,
  threads,
  openRootId,
  threadListOpen = false,
  onOpen,
  mentions = [],
  onLocateMention,
  onReadMentions,
  onMentionListOpenChange,
  onRetryMentionRead,
  saving = false,
  suppressed = false,
  failures = [],
  onLocateFailure,
  onReadFailures,
}: {
  groupId?: string;
  members?: readonly BotGroupMemberView[];
  threads: readonly BotGroupThreadSummary[];
  openRootId: string | null;
  threadListOpen?: boolean;
  onOpen: (rootId: string, focusMessageId?: string) => void;
  mentions?: readonly GroupMaskMention[];
  onLocateMention?: (mention: GroupMaskMention) => void;
  onMentionListOpenChange?: (open: boolean) => void;
  onReadMentions?: (ids: readonly string[]) => void;
  onRetryMentionRead?: () => void;
  saving?: boolean;
  suppressed?: boolean;
  failures?: readonly BotGroupFailureAlert[];
  onLocateFailure?: (alert: BotGroupFailureAlert) => void;
  onReadFailures?: (alerts: readonly BotGroupFailureAlert[]) => void;
}) {
  const { t } = useTranslation();
  const scope = sessionScopeKey(groupId);
  const [open, setOpen] = useState(false);
  const [retained, setRetained] = useState<RetainedAttention | null>(null);
  const [dismissal, setDismissal] = useState<SessionDismissal>(() => (scope ? sessionDismissals.get(scope) : undefined) ?? EMPTY_DISMISSAL);

  const isOpen = open && !suppressed;
  useEffect(() => {
    if (suppressed && open) setOpen(false);
  }, [suppressed, open]);
  useEffect(() => {
    if (!isOpen) return;
    onMentionListOpenChange?.(true);
    return () => onMentionListOpenChange?.(false);
  }, [isOpen, onMentionListOpenChange]);

  useEffect(() => {
    setDismissal((scope ? sessionDismissals.get(scope) : undefined) ?? EMPTY_DISMISSAL);
    setOpen(false);
    setRetained(null);
  }, [scope]);

  useEffect(() => {
    if (!onRetryMentionRead && dismissal.readError) {
      setDismissal(prev => {
        if (!prev.readError) return prev;
        const next: SessionDismissal = { ...prev, readError: false };
        writeSessionDismissal(scope, next);
        return next;
      });
    }
  }, [onRetryMentionRead, dismissal.readError, scope]);

  const activeFailures = useMemo(
    () => failures.filter(alert => !openRootId || alert.threadRootId !== openRootId),
    [failures, openRootId],
  );
  const hinted = useMemo(() => botGroupHintThreads(threads, openRootId), [threads, openRootId]);
  const unread = useMemo(
    () => mentions.filter(entry => !dismissal.mentions.has(entry.messageId)),
    [mentions, dismissal.mentions],
  );
  const updates = useMemo(
    () => (threadListOpen ? [] : hinted.filter(thread => (thread.unread.latest ?? 0) > (dismissal.threads.get(thread.rootId) ?? -1))),
    [threadListOpen, hinted, dismissal.threads],
  );
  const retry = !!onRetryMentionRead && !dismissal.readError;

  const retainedUnvisitedFailures = useMemo(
    () => (retained ? retained.failures.filter(item => !retained.visited.has(`f:${item.key}`)) : []),
    [retained],
  );
  const retainedUnvisitedMentions = useMemo(
    () => (retained ? retained.mentions.filter(item => !retained.visited.has(`m:${item.messageId}`)) : []),
    [retained],
  );
  const pillFailures = useMemo(
    () => mergeUnique(activeFailures, retainedUnvisitedFailures, item => item.key),
    [activeFailures, retainedUnvisitedFailures],
  );
  const pillMentions = useMemo(
    () => mergeUnique(unread, retainedUnvisitedMentions, item => item.messageId),
    [unread, retainedUnvisitedMentions],
  );

  const total = pillFailures.length + pillMentions.length + updates.length;
  const hasInboxItems = Boolean(retained?.failures.length || retained?.mentions.length || updates.length || retry);

  useEffect(() => {
    if (open && (suppressed || !hasInboxItems)) setOpen(false);
  }, [open, suppressed, hasInboxItems]);

  const memberByBotId = useMemo(() => new Map(members?.map(member => [member.botId, member])), [members]);
  if (suppressed || (!isOpen && total === 0 && !retry)) return null;

  const buildSegment = (kind: AttentionKind, count: number): AttentionSegment => (
    kind === 'failure'
      ? { kind, count, label: t('bots.groupChat.failureHint.title'), icon: <CircleAlert size={13} className="shrink-0 text-[var(--card-status-error)]" aria-hidden /> }
      : kind === 'mention'
        ? { kind, count, label: t('bots.groupChat.mask.catchup.me'), icon: <AtSign size={13} className="shrink-0 text-[var(--bot-unread-bg)]" aria-hidden /> }
        : { kind, count, label: t(key('indexTitle')), icon: <MessagesSquare size={13} className="shrink-0 text-[var(--text-secondary)]" aria-hidden /> }
  );

  const segments: AttentionSegment[] = [
    ...(pillFailures.length > 0 ? [buildSegment('failure', pillFailures.length)] : []),
    ...(pillMentions.length > 0 || retry ? [buildSegment('mention', pillMentions.length)] : []),
    ...(updates.length > 0 ? [buildSegment('thread', updates.length)] : []),
  ];

  const title = t('bots.groupChat.attentionTitle');
  const dismissLabel = t(key('hintDismiss'));
  const mentionTitle = t('bots.groupChat.mask.catchup.title');
  const triggerAriaLabel = segments.length > 0
    ? segments.map(segment => (segment.count > 0 ? `${segment.label} ${segment.count}` : segment.label)).join(' · ')
    : title;

  const close = () => {
    setOpen(false);
    setRetained(prev => {
      if (!prev) return null;
      const nextFailures = prev.failures.filter(item => !prev.visited.has(`f:${item.key}`));
      const nextMentions = prev.mentions.filter(item => !prev.visited.has(`m:${item.messageId}`));
      return nextFailures.length || nextMentions.length
        ? { failures: nextFailures, mentions: nextMentions, visited: new Set() }
        : null;
    });
  };

  const toggleInbox = () => {
    if (open) { close(); return; }
    setRetained({ failures: pillFailures, mentions: pillMentions, visited: new Set() });
    setOpen(true);
    if (activeFailures.length) onReadFailures?.(activeFailures);
    if (unread.length) onReadMentions?.(unread.map(entry => entry.messageId));
  };

  const visitItem = (id: string, inThread: boolean) => {
    if (!retained) { setOpen(false); return; }
    const nextVisited = new Set(retained.visited).add(id);
    const remFailures = retained.failures.filter(item => !nextVisited.has(`f:${item.key}`));
    const remMentions = retained.mentions.filter(item => !nextVisited.has(`m:${item.messageId}`));
    const remaining = remFailures.length + remMentions.length + updates.length;
    if (!inThread || remaining === 0) {
      setOpen(false);
      setRetained(remFailures.length || remMentions.length
        ? { failures: remFailures, mentions: remMentions, visited: new Set() }
        : null);
    } else {
      setRetained({ ...retained, visited: nextVisited });
    }
  };

  const dismiss = () => {
    const next: SessionDismissal = {
      mentions: new Set([...dismissal.mentions, ...unread.map(entry => entry.messageId)]),
      threads: new Map([...dismissal.threads, ...seenThreads(updates)]),
      readError: !!onRetryMentionRead,
    };
    writeSessionDismissal(scope, next);
    setDismissal(next);
    if (activeFailures.length) onReadFailures?.(activeFailures);
    setOpen(false);
    setRetained(null);
  };

  return (
    <Popover open={isOpen} onOpenChange={nextOpen => { if (!nextOpen) close(); }}>
      <PopoverAnchor asChild>
        <div data-group-attention-actions="" data-thread-hint="" className={cn(
          'absolute bottom-3 right-2 z-raised flex h-8 max-w-[calc(100%-16px)] items-center overflow-hidden rounded-full text-12 font-medium text-[var(--text-primary)]',
          'pointer-events-auto border border-[var(--border-default)] bg-[var(--surface-elevated)] animate-float-in motion-reduce:animate-none',
        )}>
          <button type="button" data-testid="group-attention-hint" data-count={total}
            aria-haspopup="dialog" aria-expanded={isOpen} aria-label={triggerAriaLabel}
            className={cn(
              'flex h-full items-center pl-3 pr-2.5 hover:bg-[var(--surface-hover)]',
              isOpen && 'bg-[var(--surface-hover)]',
              FOCUS,
              'focus-visible:ring-inset',
            )}
            onClick={toggleInbox}>
            {segments.length === 1 ? (
              <span data-attention-kind={segments[0].kind} className="inline-flex items-center gap-1.5">
                {segments[0].icon}
                <span className="leading-none">{segments[0].label}</span>
                {segments[0].count > 0 && <span className="font-normal leading-none tabular-nums text-[var(--text-secondary)]">{segments[0].count}</span>}
              </span>
            ) : (
              <span className="inline-flex items-center gap-2.5">
                {segments.map(segment => (
                  <span key={segment.kind} data-attention-kind={segment.kind} className="inline-flex items-center gap-1">
                    {segment.icon}
                    {segment.count > 0 && <span className="leading-none tabular-nums text-[var(--text-primary)]">{segment.count}</span>}
                  </span>
                ))}
              </span>
            )}
          </button>
          <span aria-hidden className="h-3.5 w-px bg-[var(--border-default)]" />
          <Tip text={dismissLabel}><button type="button" aria-label={dismissLabel} onClick={dismiss}
            className={cn('flex h-full w-7 items-center justify-center text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]', FOCUS, 'focus-visible:ring-inset')}>
            <X size={12} aria-hidden />
          </button></Tip>
        </div>
      </PopoverAnchor>
      <PopoverContent side="top" align="end" sideOffset={8} aria-label={title}
        onInteractOutside={event => { if (event.target instanceof Element && event.target.closest('[data-group-attention-actions]')) event.preventDefault(); }}
        onOpenAutoFocus={event => {
          event.preventDefault();
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true });
        }}
        className="max-h-[min(360px,var(--radix-popover-content-available-height))] w-[336px] max-w-[calc(100vw-32px)] divide-y divide-[var(--border-default)] overflow-y-auto p-1.5">
        {!!retained?.failures.length && <HintSection title={t('bots.groupChat.failureHint.title')} count={retained.failures.length} testId="group-failure-list"
          icon={<CircleAlert size={13} className="text-[var(--card-status-error)]" />}>
          {retained.failures.map(entry => <FailureRow key={entry.key} entry={entry} member={memberByBotId.get(entry.botId)}
            unread={!retained.visited.has(`f:${entry.key}`)}
            onLocate={() => {
              visitItem(`f:${entry.key}`, Boolean(entry.threadRootId));
              onLocateFailure?.(entry);
            }} />)}
        </HintSection>}
        {(!!retained?.mentions.length || retry) && <HintSection title={mentionTitle} displayTitle={stripLeadingAt(mentionTitle)} count={retained?.mentions.length ?? 0} testId="group-mention-list"
          icon={<AtSign size={13} className="text-[var(--bot-unread-bg)]" />}>
          {retry && <ErrorNotice role="alert" message={t('bots.groupChat.mask.catchup.markReadFailed')}
            actions={<Button type="button" size="md" variant="secondary" disabled={saving} onClick={onRetryMentionRead}>{t('commonUi.retry')}</Button>} />}
          {retained?.mentions.map(entry => <MentionRow key={entry.messageId} entry={entry} unread={!retained.visited.has(`m:${entry.messageId}`)} onLocate={() => {
            visitItem(`m:${entry.messageId}`, Boolean(entry.threadRootId));
            onLocateMention?.(entry);
          }} />)}
        </HintSection>}
        {updates.length > 0 && <HintSection title={t(key('hintOne'))} count={updates.length} testId="group-thread-updates"
          icon={<MessagesSquare size={13} className="text-[var(--text-secondary)]" />}>
          {updates.map(thread => <button key={thread.rootId} type="button" data-thread-hint-row={thread.rootId}
            onClick={() => {
              if (total <= 1) close();
              if (thread.unread.mentioned && thread.lastMention?.messageId) onOpen(thread.rootId, thread.lastMention.messageId);
              else onOpen(thread.rootId);
            }} className={cn('flex min-h-8 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-13 hover:bg-[var(--surface-hover)]', FOCUS)}>
            <span className="min-w-0 flex-1 truncate">{formatBotGroupThreadRootTitle(thread, {
              kinds: { task: t(key('rootKind.task')), image: t(key('rootKind.image')), video: t(key('rootKind.video')), audio: t(key('rootKind.audio')),
                file: t(key('rootKind.file')), share: t(key('rootKind.share')), card: t(key('rootKind.card')) }, empty: t(key('emptyReply')),
            })}</span><ArrowUpRight size={13} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
          </button>)}
        </HintSection>}
      </PopoverContent>
    </Popover>
  );
}
