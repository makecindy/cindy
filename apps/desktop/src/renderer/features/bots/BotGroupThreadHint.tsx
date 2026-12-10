import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { createGroupMentionDismissals, GROUP_MENTION_HINT_MS } from '@cindy/maker-shared/botGroupMentions';
import { AtSign, ArrowUpRight, ChevronRight, MessagesSquare, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isBotGroupRuntimeFailureCode, readBotGroupRuntimeFailureReason, type BotGroupFailureAlert, type BotGroupThreadSummary } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import type { GroupMaskMention } from './groupMaskPresentation';

const key = (name: string) => `bots.groupChat.server.thread.${name}`;
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

export function botGroupHintThreads(threads: readonly BotGroupThreadSummary[], openRootId: string | null) {
  return threads.filter(thread => thread.rootId !== openRootId && thread.unread.count > 0 && (thread.unread.mentioned || thread.following === true));
}

interface HintDismissal {
  threads: ReadonlyMap<string, number>;
}
const EMPTY_DISMISSAL: HintDismissal = { threads: new Map() };
const hintDismissals = new Map<string, HintDismissal>();
const mentionDismissals = createGroupMentionDismissals();
const dismissalListeners = new Set<() => void>();
const MAX_DISMISSED_GROUPS = 200;

function subscribeDismissals(listener: () => void) {
  dismissalListeners.add(listener);
  return () => { dismissalListeners.delete(listener); };
}

function useHintDismissal(groupId: string) {
  const owner = getDataOwnerGeneration();
  const scope = JSON.stringify([owner.dataOwnerId, owner.generation, groupId]);
  const current = useSyncExternalStore(subscribeDismissals, () => hintDismissals.get(scope) ?? EMPTY_DISMISSAL);
  const dismiss = (threads: readonly BotGroupThreadSummary[]) => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const previous = hintDismissals.get(scope) ?? EMPTY_DISMISSAL;
    const next = {
      threads: new Map([...previous.threads, ...threads.map(thread => [thread.rootId, thread.unread.latest ?? 0] as const)]),
    };
    hintDismissals.delete(scope);
    hintDismissals.set(scope, next);
    if (hintDismissals.size > MAX_DISMISSED_GROUPS) hintDismissals.delete(hintDismissals.keys().next().value!);
    for (const listener of dismissalListeners) listener();
  };
  const dismissedMentions = useSyncExternalStore(mentionDismissals.subscribe, () => mentionDismissals.get(scope));
  return { current, dismiss, dismissedMentions, scope };
}

const hasNews = (threads: readonly BotGroupThreadSummary[], dismissed: ReadonlyMap<string, number>) =>
  threads.some(thread => (thread.unread.latest ?? 0) > (dismissed.get(thread.rootId) ?? -1));

function UnreadDot() {
  return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--bot-unread-bg)]" />;
}

function FailureDot() {
  return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--card-status-error)]" />;
}

function FailureRow({ entry, onLocate }: { entry: BotGroupFailureAlert; onLocate: () => void }) {
  const { t } = useTranslation();
  const publicReason = readBotGroupRuntimeFailureReason(entry.code, entry.reason);
  const code = isBotGroupRuntimeFailureCode(entry.code) ? entry.code : 'RUNTIME_ERROR';
  const summary = t(
    publicReason ? `bots.groupChat.notice.runtimeFailureReason.${publicReason}` : `bots.groupChat.notice.runtimeFailure.${code}`,
    { name: entry.botName },
  ).split('\n')[0] ?? '';
  return (
    <div className="border-b border-[var(--border-default)] px-2 py-2 last:border-b-0">
      <div className="flex min-h-6 items-center gap-2 text-12">
        <FailureDot />
        {entry.botName ? <span className="truncate font-medium text-[var(--text-primary)]">{entry.botName}</span> : null}
        {entry.threadRootId !== undefined ? (
          <span className="shrink-0 text-[var(--text-tertiary)]">
            {t(`bots.groupChat.mask.catchup.${entry.threadRootId ? 'thread' : 'main'}`)}
          </span>
        ) : null}
      </div>
      <button type="button" data-failure-alert={entry.key} onClick={onLocate}
        className={cn('flex min-h-8 w-full items-start gap-2 rounded-lg py-1 text-left hover:bg-[var(--surface-hover)]', FOCUS)}>
        <span className="min-w-0 flex-1 break-words text-13 leading-normal text-[var(--text-secondary)]">{summary}</span>
        <ArrowUpRight size={13} aria-hidden className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
      </button>
    </div>
  );
}

export function MentionRow({ entry, onLocate, unread = true }: { entry: GroupMaskMention; onLocate: () => void; unread?: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const replyId = useId();
  return (
    <div className="border-b border-[var(--border-default)] px-2 py-2 last:border-b-0">
      <div className="flex min-h-8 items-center gap-2 text-12">
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          {unread && <UnreadDot />}
          <span className="break-words font-medium text-[var(--text-primary)]">{entry.authorName}</span>
          <span className="text-[var(--text-tertiary)]">{t(`bots.groupChat.mask.catchup.${entry.threadRootId ? 'thread' : 'main'}`)}</span>
        </span>
        {entry.reply && <button type="button" data-mention-reply={entry.messageId} aria-expanded={expanded} aria-controls={replyId}
          onClick={() => setExpanded(value => !value)}
          className={cn('flex min-h-8 shrink-0 items-center gap-1 rounded-lg text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]', FOCUS)}>
          <span>{t('bots.groupChat.mask.catchup.answered')}</span>
          <ChevronRight size={12} aria-hidden className={cn('shrink-0', expanded && 'rotate-90')} />
        </button>}
      </div>
      <button type="button" data-mention-message={entry.messageId} onClick={onLocate}
        className={cn('flex min-h-8 w-full items-start gap-2 rounded-lg py-1 text-left hover:bg-[var(--surface-hover)]', FOCUS)}>
        <span className="min-w-0 flex-1 break-words text-13 leading-normal text-[var(--text-primary)]">{entry.text}</span>
        <ArrowUpRight size={13} aria-hidden className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
      </button>
      {entry.reply && <div id={replyId} hidden={!expanded} className="mb-1 mt-2 space-y-1.5 border-l border-[var(--border-default)] py-1 pl-3">
        <div className="flex items-center gap-1.5 text-12 font-medium text-[var(--text-secondary)]">
          <BotAvatar bot={entry.reply.companion} size="xs" /><span>{entry.reply.companion.name}</span>
        </div>
        <p className="break-words text-13 leading-normal text-[var(--text-secondary)]">{entry.reply.text}</p>
      </div>}
    </div>
  );
}

export function BotGroupThreadHint({ groupId, threads, openRootId, onOpen, onOpenList, mentions = [], onLocateMention, failures = [], onLocateFailure, onDismissFailures, active = true, suppressed = false }: {
  groupId: string;
  threads: readonly BotGroupThreadSummary[];
  openRootId: string | null;
  onOpen: (rootId: string, focusMessageId?: string) => void;
  onOpenList?: (filter?: 'mine' | 'all') => void;
  mentions?: readonly GroupMaskMention[];
  onLocateMention?: (mention: GroupMaskMention) => void;
  failures?: readonly BotGroupFailureAlert[];
  onLocateFailure?: (alert: BotGroupFailureAlert) => void;
  onDismissFailures?: () => void;
  active?: boolean;
  suppressed?: boolean;
}) {
  const { t } = useTranslation();
  const [listOpen, setListOpen] = useState(false);
  useEffect(() => { if (suppressed) setListOpen(false); }, [suppressed]);
  const { current: dismissed, dismiss, dismissedMentions, scope } = useHintDismissal(groupId);
  const fresh = mentions.filter(entry => !dismissedMentions.has(entry.messageId));
  const batch = JSON.stringify(fresh.map(entry => entry.messageId).sort());
  const dismissBatch = () => mentionDismissals.dismiss(scope, JSON.parse(batch) as string[]);
  const visit = useRef({ scope, active: false, batch });
  if (visit.current.scope === scope) visit.current.batch = batch;
  useEffect(() => {
    const token = { scope, active, batch };
    visit.current = token;
    if (!active) return;
    return () => {
      const leaving = JSON.parse(token.batch) as string[];
      queueMicrotask(() => {
        if (visit.current === token || visit.current.scope !== scope || !visit.current.active) mentionDismissals.dismiss(scope, leaving);
      });
    };
  }, [scope, active]);
  useEffect(() => {
    if (!active || batch === '[]') return;
    const timer = setTimeout(() => mentionDismissals.dismiss(scope, JSON.parse(batch) as string[]), GROUP_MENTION_HINT_MS);
    return () => clearTimeout(timer);
  }, [scope, active, batch]);
  const hasFailures = failures.length > 0;
  const prevHasFailures = useRef(hasFailures);
  useEffect(() => {
    if (prevHasFailures.current && !hasFailures) setListOpen(false);
    prevHasFailures.current = hasFailures;
  }, [hasFailures]);
  const hasMentionInbox = active && fresh.length > 0;
  const hinted = botGroupHintThreads(threads, openRootId).filter(thread => !mentions.some(mention => mention.threadRootId === thread.rootId));
  const otherHint = hasFailures || hasNews(hinted, dismissed.threads) || listOpen;
  if (!otherHint && !hasMentionInbox) return null;
  const mentioned = hinted.some(thread => thread.unread.mentioned);
  const singleFailure = failures.length === 1 ? failures[0]! : null;
  const label = hasFailures
    ? (singleFailure
      ? (singleFailure.botName ? t('bots.groupChat.failureHint.one', { name: singleFailure.botName }) : t('bots.groupChat.failureHint.oneAnonymous'))
      : t('bots.groupChat.failureHint.many', { count: failures.length }))
    : hinted.length === 1 ? t(key('hintOne')) : t(key('hintMany'), { count: hinted.length });
  const usePopover = hasFailures && (failures.length > 1 || listOpen);
  const open = (rootId: string, focusMessageId?: string) => {
    setListOpen(false);
    if (focusMessageId) onOpen(rootId, focusMessageId);
    else onOpen(rootId);
  };
  const handlePrimaryClick = () => {
    if (hasFailures) {
      if (singleFailure) {
        setListOpen(false);
        onLocateFailure?.(singleFailure);
        return;
      }
      setListOpen(value => !value);
      return;
    }
    if (hinted.length === 1) {
      const single = hinted[0]!;
      open(single.rootId, single.unread.mentioned ? single.lastMention?.messageId : undefined);
      return;
    }
    if (onOpenList) {
      onOpenList('mine');
      return;
    }
    if (hinted[0]) {
      const first = hinted[0];
      open(first.rootId, first.unread.mentioned ? first.lastMention?.messageId : undefined);
    }
  };
  const handleDismiss = () => {
    if (hasFailures) {
      onDismissFailures?.();
      setListOpen(false);
      return;
    }
    dismiss(hinted);
    setListOpen(false);
  };
  return (
    <div className="pointer-events-none absolute bottom-2 right-2 z-raised flex max-w-[calc(100%-16px)] flex-col items-end gap-1">
      {hasMentionInbox && <div data-thread-hint="" data-mention-hint="" className="pointer-events-auto flex max-w-full items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-13 text-[var(--text-primary)]">
        <button type="button" data-testid="group-mention-hint" data-count={fresh.length} onClick={() => onLocateMention?.(fresh.at(-1)!)}
          className={cn('flex min-w-0 items-center gap-2 rounded-full py-1.5 pl-3 pr-1 leading-5', FOCUS)}>
          <AtSign size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
          <UnreadDot />
          <span className="truncate">{t('bots.groupChat.mask.catchup.mentionedYou')} · {fresh.length}</span>
        </button>
        <Tip text={t(key('hintDismiss'))}>
          <button type="button" data-testid="group-mention-dismiss" aria-label={t(key('hintDismiss'))} onMouseDown={event => event.preventDefault()} onClick={dismissBatch}
            className={cn('mr-1 flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]', FOCUS)}>
            <X size={12} aria-hidden />
          </button>
        </Tip>
      </div>}
      {otherHint && <Popover open={usePopover && listOpen && !suppressed} onOpenChange={setListOpen}>
      <PopoverAnchor asChild>
        <div data-thread-hint="" data-failure-hint={hasFailures ? '' : undefined} className="pointer-events-auto flex max-w-full items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-13 text-[var(--text-primary)]">
          <button type="button" data-testid={hasFailures ? 'group-failure-hint' : 'group-attention-hint'} data-count={hasFailures ? failures.length : hinted.length}
            aria-haspopup={usePopover ? 'dialog' : undefined} aria-expanded={usePopover ? listOpen : undefined}
            onClick={handlePrimaryClick}
            className={cn('flex min-w-0 items-center gap-2 rounded-full py-1.5 pl-3 pr-1 leading-5', FOCUS)}>
            {hasFailures ? <FailureDot /> : (
              <>
                <MessagesSquare size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
                <UnreadDot />
              </>
            )}
            <span className="truncate">{label}</span>
            {singleFailure?.threadRootId ? <span className="shrink-0 text-[var(--text-tertiary)]"><span aria-hidden className="mr-1.5">·</span>{t('bots.groupChat.mask.catchup.thread')}</span> : null}
            {!hasFailures && mentioned ? <span className="shrink-0 font-medium"><span aria-hidden className="mr-1.5 font-normal text-[var(--text-tertiary)]">·</span>{t(key('hintMentioned'))}</span> : null}
          </button>
          <Tip text={t(key('hintDismiss'))}>
            <button type="button" aria-label={t(key('hintDismiss'))} onMouseDown={event => event.preventDefault()} onClick={handleDismiss}
              className={cn('mr-1 flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]', FOCUS)}>
              <X size={12} aria-hidden />
            </button>
          </Tip>
        </div>
      </PopoverAnchor>
      <PopoverContent side="top" align="end" sideOffset={8} aria-label={t(hasFailures ? 'bots.groupChat.failureHint.title' : 'bots.groupChat.mask.catchup.title')}
        className="max-h-[420px] w-[380px] max-w-[calc(100vw-32px)] overflow-y-auto p-1.5">
        {hasFailures ? <section data-testid="group-failure-list">
          <header className="flex items-center justify-between gap-3 px-2 py-1.5">
            <h3 className="text-12 font-medium text-[var(--text-tertiary)]">{t('bots.groupChat.failureHint.title')}</h3>
            {onDismissFailures && <button type="button" onClick={() => { setListOpen(false); onDismissFailures(); }}
              className={cn('min-h-8 text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]', FOCUS)}>{t('bots.groupChat.failureHint.dismissAll')}</button>}
          </header>
          {failures.map(entry => <FailureRow key={entry.key} entry={entry} onLocate={() => { setListOpen(false); onLocateFailure?.(entry); }} />)}
        </section> : (
          <p className="px-2 py-4 text-13 text-[var(--text-secondary)]">{t('bots.groupChat.mask.catchup.empty')}</p>
        )}
      </PopoverContent>
    </Popover>}
    </div>
  );
}
