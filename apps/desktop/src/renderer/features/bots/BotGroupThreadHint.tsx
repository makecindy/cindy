import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import {
  createGroupMentionDismissals,
  formatBotGroupMentionPreview,
  GROUP_MENTION_HINT_MS,
} from '@cindy/maker-shared/botGroupMentions';
import { AtSign, ArrowUpRight, ChevronRight, MessagesSquare, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { BotGroupThreadSummary } from '../../../shared/botGroupChat';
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

export function MentionRow({ entry, onLocate, unread = true }: { entry: GroupMaskMention; onLocate: () => void; unread?: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const replyId = useId();
  const preview = formatBotGroupMentionPreview(entry.text);
  const replyPreview = entry.reply ? formatBotGroupMentionPreview(entry.reply.text) : '';
  return (
    <div className="border-b border-[var(--border-default)] px-1 py-1.5 last:border-b-0">
      <div className="flex min-h-6 items-center gap-2 px-1.5 text-12">
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {unread && <UnreadDot />}
          <span className="break-words font-medium text-[var(--text-primary)]">{entry.authorName}</span>
          <span className="text-11 text-[var(--text-tertiary)]">{t(`bots.groupChat.mask.catchup.${entry.threadRootId ? 'thread' : 'main'}`)}</span>
        </span>
        {entry.reply && <button type="button" data-mention-reply={entry.messageId} aria-expanded={expanded} aria-controls={replyId}
          onClick={() => setExpanded(value => !value)}
          className={cn('flex min-h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]', FOCUS, 'focus-visible:ring-inset')}>
          <span>{t('bots.groupChat.mask.catchup.answered')}</span>
          <ChevronRight size={12} aria-hidden className={cn('shrink-0 transition-transform duration-[var(--motion-fast)]', expanded && 'rotate-90')} />
        </button>}
      </div>
      <button type="button" data-mention-message={entry.messageId} onClick={onLocate}
        className={cn('group mt-0.5 flex min-h-8 w-full items-start gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]', FOCUS, 'focus-visible:ring-inset')}>
        <span className="line-clamp-2 min-w-0 flex-1 break-words text-13 leading-[1.45] text-[var(--text-primary)] [overflow-wrap:anywhere]">{preview}</span>
        <ArrowUpRight size={13} aria-hidden className="mt-0.5 shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)] group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-[var(--text-primary)]" />
      </button>
      {entry.reply && <div id={replyId} hidden={!expanded} className="mx-1.5 mb-1 mt-1.5 space-y-1.5 border-l border-[var(--border-default)] py-1 pl-3">
        <div className="flex items-center gap-1.5 text-12 font-medium text-[var(--text-secondary)]">
          <BotAvatar bot={entry.reply.companion} size="xs" /><span>{entry.reply.companion.name}</span>
        </div>
        <p className="line-clamp-4 break-words text-13 leading-[1.45] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{replyPreview}</p>
      </div>}
    </div>
  );
}

export function BotGroupThreadHint({ groupId, threads, openRootId, onOpen, onOpenList, mentions = [], onLocateMention, active = true, persistMentionHint = false }: {
  groupId: string;
  threads: readonly BotGroupThreadSummary[];
  openRootId: string | null;
  onOpen: (rootId: string, focusMessageId?: string) => void;
  onOpenList?: (filter?: 'mine' | 'all') => void;
  mentions?: readonly GroupMaskMention[];
  onLocateMention?: (mention: GroupMaskMention) => void;
  active?: boolean;
  persistMentionHint?: boolean;
}) {
  const { t } = useTranslation();
  const { current: dismissed, dismiss, dismissedMentions, scope } = useHintDismissal(groupId);
  const fresh = mentions.filter(entry => !dismissedMentions.has(entry.messageId));
  const batch = JSON.stringify(fresh.map(entry => entry.messageId).sort());
  const dismissBatch = () => mentionDismissals.dismiss(scope, JSON.parse(batch) as string[]);
  const visit = useRef({ scope, active: false, batch });
  if (visit.current.scope === scope) visit.current.batch = batch;
  useEffect(() => {
    const token = { scope, active, batch };
    visit.current = token;
    if (!active || persistMentionHint) return;
    return () => {
      const leaving = JSON.parse(token.batch) as string[];
      queueMicrotask(() => {
        if (visit.current === token || visit.current.scope !== scope || !visit.current.active) mentionDismissals.dismiss(scope, leaving);
      });
    };
  }, [scope, active, persistMentionHint]);
  useEffect(() => {
    if (!active || persistMentionHint || batch === '[]') return;
    const timer = setTimeout(() => mentionDismissals.dismiss(scope, JSON.parse(batch) as string[]), GROUP_MENTION_HINT_MS);
    return () => clearTimeout(timer);
  }, [scope, active, persistMentionHint, batch]);
  const hasMentionInbox = active && fresh.length > 0;
  const hinted = botGroupHintThreads(threads, openRootId).filter(thread => !mentions.some(mention => mention.threadRootId === thread.rootId));
  const otherHint = hasNews(hinted, dismissed.threads);
  if (!otherHint && !hasMentionInbox) return null;
  const mentioned = hinted.some(thread => thread.unread.mentioned);
  const label = hinted.length === 1 ? t(key('hintOne')) : t(key('hintMany'), { count: hinted.length });
  const open = (rootId: string, focusMessageId?: string) => {
    if (focusMessageId) onOpen(rootId, focusMessageId);
    else onOpen(rootId);
  };
  const handlePrimaryClick = () => {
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
  const handleDismiss = () => dismiss(hinted);
  return (
    <div className="pointer-events-none absolute bottom-2 right-2 z-raised flex max-w-[calc(100%-16px)] flex-col items-end gap-1">
      {hasMentionInbox && <div data-thread-hint="" data-mention-hint="" className="pointer-events-auto flex max-w-full items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-13 text-[var(--text-primary)]">
        <button type="button" data-testid="group-mention-hint" data-count={fresh.length}
          onMouseDown={event => event.preventDefault()} onClick={() => onLocateMention?.(fresh.at(-1)!)}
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
      {otherHint && <div data-thread-hint="" className="pointer-events-auto flex max-w-full items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-13 text-[var(--text-primary)]">
        <button type="button" data-testid="group-attention-hint" data-count={hinted.length}
          onClick={handlePrimaryClick}
          className={cn('flex min-w-0 items-center gap-2 rounded-full py-1.5 pl-3 pr-1 leading-5', FOCUS)}>
          <MessagesSquare size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
          <UnreadDot />
          <span className="truncate">{label}</span>
          {mentioned ? <span className="shrink-0 font-medium"><span aria-hidden className="mr-1.5 font-normal text-[var(--text-tertiary)]">·</span>{t(key('hintMentioned'))}</span> : null}
        </button>
        <Tip text={t(key('hintDismiss'))}>
          <button type="button" aria-label={t(key('hintDismiss'))} onMouseDown={event => event.preventDefault()} onClick={handleDismiss}
            className={cn('mr-1 flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]', FOCUS)}>
            <X size={12} aria-hidden />
          </button>
        </Tip>
      </div>}
    </div>
  );
}
