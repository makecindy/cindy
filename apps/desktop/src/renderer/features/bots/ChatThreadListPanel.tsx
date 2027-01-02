import { useThreadMarks } from './sidebarUnread';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Bell, BellRing, ChevronRight, CircleDot, GitPullRequest, Lock, MessagesSquare, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useGroupPluginSummary } from './GroupPluginShare';
import { prStatusKey, prStatusQuery, type PrIdentity } from '@cindy/maker-shared';
import {
  botGroupCodeRefLabel,
  botGroupThreadActivityAt,
  botGroupThreadPreview,
  includeRunningThreadRoots,
  runningBotGroupThreadIds,
  filterBotGroupThreads,
  formatBotGroupThreadRootTitle,
  isBotGroupThreadActionable,
  pickBotGroupThreadDisplayRefs,
  type BotGroupThreadFilter,
} from '@cindy/maker-shared/botGroupPresentation';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { Button } from '@/components/ui/button';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { MessageRelativeTimeText } from '@/components/chat/MessageRelativeTimeText';
import { formatAbsolute } from '@/hooks/useRelativeTime';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { PrStatusResult } from '@/lib/gitContext.types';
import { MAX_STATUS_BATCH, MAX_TASK_STATUS_QUERIES } from '@/lib/prStatus';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  botGroupDeletedThreadRootIds,
  botGroupFollowedRootIds,
  botGroupLiveThreadsSignature,
  botGroupThreadTailMutationCursor,
  botGroupThreadMentionReads,
  mergeBotGroupLiveThreadOverlay,
  mergeBotGroupServerThreadHeadPage,
  type BotGroupMemberView,
  type BotGroupThreadCodeRef,
  type BotGroupMessageView,
  type BotGroupRoundView,
  type BotGroupThreadSummary,
} from '../../../shared/botGroupChat';
import {
  PR_STATUS_ICON,
  prStatusIconColor,
  shouldShowPrAttentionDot,
} from '../cc-agent/gitContextPrVisuals';
import { BotAvatar } from './BotAvatar';
import { chatErrorKey } from './ChatServerControls';
import { ThreadPanel } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';

const key = (name: string) => `bots.groupChat.server.thread.${name}`;
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';
const MAX_RATE_LIMIT_LIVE_RETRIES = 2;

function toPrIdentity(ref: BotGroupThreadCodeRef): PrIdentity {
  return {
    owner: ref.owner,
    repo: ref.repo,
    prNumber: ref.number,
    ...(ref.provider === 'gitlab' ? { provider: ref.provider, host: ref.host } : {}),
  };
}

function memberFor(members: readonly BotGroupMemberView[], botId: string | null) {
  return botId ? members.find(member => member.botId === botId) : undefined;
}

function ThreadCodeRefChip({
  codeRef,
  prStatus,
  isDark,
}: {
  codeRef: BotGroupThreadCodeRef;
  prStatus?: PrStatusResult;
  isDark: boolean;
}) {
  const { t } = useTranslation();
  const label = botGroupCodeRefLabel(codeRef);
  const isPr = codeRef.kind === 'pr';
  const kind = isPr && prStatus?.ok ? prStatus.status : null;
  const unresolvedCount = isPr && prStatus?.ok ? prStatus.unresolvedCount : null;
  const failedChecksCount = isPr && prStatus?.ok ? (prStatus.checks?.failed ?? null) : null;
  const showDot = isPr && shouldShowPrAttentionDot(kind, unresolvedCount, failedChecksCount);
  const Icon = isPr ? (kind ? PR_STATUS_ICON[kind] : GitPullRequest) : CircleDot;
  const iconColor = isPr
    ? prStatusIconColor(kind, isDark ? 'dark' : 'light', prStatus?.ok ? prStatus.conflicts : null)
    : undefined;
  const repoLabel = `${codeRef.owner}/${codeRef.repo}${label}`;
  const statusSuffix = kind ? ` · ${t(`ccAgent.gitContext.pr.status.${kind}`)}` : '';
  const titleSuffix = isPr && prStatus?.ok && prStatus.title ? ` · ${prStatus.title}` : '';
  const unresolvedSuffix = showDot && unresolvedCount
    ? ` · ${t('ccAgent.gitContext.pr.unresolved', { count: unresolvedCount })}`
    : '';
  const failedChecksSuffix = showDot && failedChecksCount
    ? ` · ${t('ccAgent.gitContext.pr.checksFailed', { count: failedChecksCount })}`
    : '';
  const tip = `${repoLabel}${statusSuffix}${titleSuffix}${unresolvedSuffix}${failedChecksSuffix}`;

  return (
    <Tip text={tip}>
      <button
        type="button"
        data-thread-ref-kind={codeRef.kind}
        data-thread-ref-number={codeRef.number}
        aria-label={tip}
        onClick={event => {
          event.stopPropagation();
          void window.electronAPI?.openExternal?.(codeRef.url);
        }}
        className={cn(
          'inline-flex shrink-0 items-center gap-0.5 rounded px-1 -mx-1 py-0.5 font-mono text-11 leading-[1.455] text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
          FOCUS,
        )}
      >
        <span className="relative shrink-0">
          <Icon
            size={11}
            strokeWidth={1.75}
            aria-hidden
            className="block"
            style={iconColor ? { color: iconColor } : undefined}
          />
          {showDot ? (
            <span
              aria-hidden
              className="absolute -right-[1.5px] -top-[1.5px] size-[5px] rounded-full bg-[var(--status-bar-accent)] outline outline-1 outline-[var(--surface)]"
            />
          ) : null}
        </span>
        <span>{label}</span>
      </button>
    </Tip>
  );
}

function ThreadIndexRow({
  groupId,
  thread,
  preview,
  running,
  members,
  prStatuses,
  isDark,
  togglingFollow,
  onOpen,
  onToggleFollow,
  onLocateRoot,
}: {
  groupId: string;
  thread: BotGroupThreadSummary;
  preview: ReturnType<typeof botGroupThreadPreview>;
  running: boolean;
  members: readonly BotGroupMemberView[];
  prStatuses: ReadonlyMap<string, PrStatusResult>;
  isDark: boolean;
  togglingFollow: boolean;
  onOpen: (rootId: string, focusMessageId?: string, thread?: BotGroupThreadSummary) => void;
  onToggleFollow?: () => void;
  onLocateRoot?: () => void;
}) {
  const { t } = useTranslation();
  const rootMember = memberFor(members, thread.rootAuthorBotId);
  const unread = useThreadMarks(groupId, thread.rootId, thread.unread);
  const actionable = isBotGroupThreadActionable({ ...thread, unread });
  const openThread = () => onOpen(thread.rootId, preview?.focusMessageId, thread);
  const runningLabel = t('bots.groupChat.task.live.running');
  const replyText = useGroupPluginSummary(preview?.text ?? '');
  const snippet = preview
    ? [preview.authorName, replyText || t(key('emptyReply'))].filter(Boolean).join(' · ')
    : running ? runningLabel : t('bots.groupChat.server.replyCount', { count: thread.replyCount });
  const activityMs = botGroupThreadActivityAt(thread);
  const activityIso = activityMs > 0 ? new Date(activityMs).toISOString() : undefined;
  const { issue, pr } = pickBotGroupThreadDisplayRefs(thread.refs);
  const prStatus = pr ? prStatuses.get(prStatusKey(toPrIdentity(pr))) : undefined;
  const rootTitle = useGroupPluginSummary(formatBotGroupThreadRootTitle(thread, {
    kinds: {
      task: t(key('rootKind.task')),
      image: t(key('rootKind.image')),
      video: t(key('rootKind.video')),
      audio: t(key('rootKind.audio')),
      file: t(key('rootKind.file')),
      share: t(key('rootKind.share')),
      card: t(key('rootKind.card')),
    },
    empty: t(key('emptyReply')),
  }));

  return (
    <div
      data-thread-index-row={thread.rootId}
      className="group/row relative rounded-lg transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover)]"
    >
      <button
        type="button"
        onClick={openThread}
        className={cn(
          'block w-full min-w-0 rounded-t-lg px-2.5 pb-0.5 pt-2 text-left',
          FOCUS,
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {running ? (
            <span className="flex size-[18px] shrink-0 items-center justify-center" title={runningLabel}>
              <Spinner role="status" aria-label={runningLabel} size={14} className="text-[var(--text-secondary)]" />
            </span>
          ) : <BotAvatar
            size="xs"
            className="h-[18px] w-[18px] shrink-0 text-11"
            bot={{
              name: thread.rootAuthorName || '?',
              avatar: rootMember?.avatar ?? null,
              avatarUrl: rootMember?.avatarUrl,
              avatarColor: rootMember?.avatarColor ?? null,
            }}
          />}
          <span
            title={rootTitle}
            className={cn(
              'min-w-0 flex-1 truncate text-13 leading-[1.54] text-[var(--text-primary)]',
              actionable ? 'font-medium' : 'font-normal',
            )}
          >
            {rootTitle}
          </span>
          {thread.following ? <BellRing size={11} aria-label={t(key('following'))} className="shrink-0 text-[var(--text-tertiary)]" /> : null}
          {thread.locked ? <Lock size={11} aria-label={t('bots.groupChat.topicCard.lockedBadge')} className="shrink-0 text-[var(--text-tertiary)]" /> : null}
          {actionable ? (
            <span
              data-thread-index-unread={unread.count}
              title={[t(key('newReplies'), { count: unread.count }), activityIso && formatAbsolute(activityIso)].filter(Boolean).join(' · ')}
              className="flex min-w-[50px] shrink-0 items-center justify-end gap-1 text-11 font-medium tabular-nums text-[var(--text-primary)] group-hover/row:opacity-0 group-focus-within/row:opacity-0"
            >
              {unread.mentioned ? <span>{t(key('mentionedYou'))}</span> : null}
              <span aria-hidden className="size-1.5 rounded-full bg-[var(--bot-unread-bg)]" />
              {unread.count}
            </span>
          ) : activityIso ? (
            <span
              title={formatAbsolute(activityIso)}
              className="min-w-[50px] shrink-0 whitespace-nowrap text-right text-11 leading-[1.455] tabular-nums text-[var(--text-tertiary)] group-hover/row:opacity-0 group-focus-within/row:opacity-0"
            >
              <MessageRelativeTimeText createdAt={activityIso} />
            </span>
          ) : null}
        </span>
      </button>

      <div className="flex min-w-0 items-center gap-2 pb-2 pl-[36px] pr-2.5">
        <button
          type="button"
          tabIndex={-1}
          onClick={openThread}
          className={cn('min-w-0 flex-1 text-left text-12 leading-[1.5] text-[var(--text-secondary)]', FOCUS)}
        >
          <span className="block truncate" title={snippet}>{snippet}</span>
        </button>
        {issue ? <ThreadCodeRefChip codeRef={issue} isDark={isDark} /> : null}
        {pr ? <ThreadCodeRefChip codeRef={pr} prStatus={prStatus} isDark={isDark} /> : null}
      </div>

      {(onToggleFollow || onLocateRoot) ? (
        <div className="pointer-events-none absolute right-2 top-1.5 flex items-center gap-0.5 opacity-0 transition-opacity duration-[var(--motion-fast)] group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100">
          {onToggleFollow && thread.following !== undefined ? (
            <Tip text={t(key(thread.following ? 'unfollowTip' : 'followTip'))}>
              <button
                type="button"
                disabled={togglingFollow}
                aria-pressed={thread.following}
                aria-label={t(key(thread.following ? 'following' : 'follow'))}
                onClick={event => { event.stopPropagation(); onToggleFollow(); }}
                className={cn(
                  'flex h-6 w-6 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] disabled:opacity-50',
                  FOCUS,
                )}
              >
                {thread.following ? <BellRing size={12} aria-hidden /> : <Bell size={12} aria-hidden />}
              </button>
            </Tip>
          ) : null}
          {onLocateRoot ? (
            <Tip text={t(key('locateInGroup'))}>
              <button
                type="button"
                aria-label={t(key('locateInGroup'))}
                onClick={event => { event.stopPropagation(); onLocateRoot(); }}
                className={cn(
                  'flex h-6 w-6 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
                  FOCUS,
                )}
              >
                <ArrowUpRight size={13} aria-hidden />
              </button>
            </Tip>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export type ServerThreadListPageCache = {
  threads: BotGroupThreadSummary[];
  hasMore: boolean;
  nextBefore: string | null;
};

const SERVER_THREAD_PAGE_LIMIT = 20;
const SERVER_SEARCH_DEBOUNCE_MS = 200;

function serverThreadPageCacheKey(groupId: string, historyRevision: string | undefined, scope: BotGroupThreadFilter): string {
  return `${groupId}:${historyRevision ?? ''}:${scope}`;
}

export function ChatThreadListPanel({
  groupId,
  threads,
  messages,
  selfActorId,
  round,
  members,
  filter,
  onFilterChange,
  syncing = false,
  serverIndexed = false,
  historyRevision,
  threadReadSignature,
  threadMutationSignature,
  pageCache,
  onOpenThread,
  onLocateRoot,
  onRefresh,
  onClose,
  resize,
  embedded = false,
  visible = true,
}: {
  groupId: string;
  threads: readonly BotGroupThreadSummary[];
  messages?: readonly BotGroupMessageView[];
  selfActorId?: string;
  round?: BotGroupRoundView;
  members: readonly BotGroupMemberView[];
  filter: BotGroupThreadFilter;
  onFilterChange: (filter: BotGroupThreadFilter) => void;
  syncing?: boolean;
  serverIndexed?: boolean;
  historyRevision?: string;
  threadReadSignature?: string;
  threadMutationSignature?: string;
  pageCache?: Map<string, ServerThreadListPageCache>;
  onOpenThread: (rootId: string, focusMessageId?: string, thread?: BotGroupThreadSummary) => void;
  onLocateRoot?: (rootId: string) => void;
  onRefresh?: () => void;
  onClose: () => void;
  resize?: ThreadPanelResize;
  embedded?: boolean;
  visible?: boolean;
}) {
  const { t } = useTranslation();
  const isDark = useIsDarkMode();
  const windowShown = useWindowShown();
  const panelShown = windowShown && visible;
  const panelShownRef = useRef(panelShown);
  panelShownRef.current = panelShown;
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [olderExpandedOverride, setOlderExpandedOverride] = useState<boolean | null>(null);
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(new Set());
  const [localFollowOverrides, setLocalFollowOverrides] = useState<ReadonlyMap<string, { following: boolean; baseSignature: string | undefined }>>(() => new Map());
  const [prStatuses, setPrStatuses] = useState<ReadonlyMap<string, PrStatusResult>>(() => new Map());
  const [reloadNonce, setReloadNonce] = useState(0);
  const serverIndexEnabled = serverIndexed && typeof window.electronAPI?.maker?.chatServer?.listThreads === 'function';
  const groupIdRef = useRef(groupId);
  groupIdRef.current = groupId;
  const historyRevisionRef = useRef(historyRevision);
  historyRevisionRef.current = historyRevision;
  const threadReadSignatureRef = useRef(threadReadSignature);
  threadReadSignatureRef.current = threadReadSignature;
  const threadMutationSignatureRef = useRef(threadMutationSignature);
  threadMutationSignatureRef.current = threadMutationSignature;
  const cacheKey = serverThreadPageCacheKey(groupId, historyRevision, filter);
  const [serverState, setServerState] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    refreshing: boolean;
    items: BotGroupThreadSummary[];
    olderItems: BotGroupThreadSummary[];
    hasMore: boolean;
    nextBefore: string | null;
    loadingMore: boolean;
    loadMoreError: boolean;
  }>(() => {
    if (!serverIndexEnabled) {
      return { status: 'idle', refreshing: false, items: [], olderItems: [], hasMore: false, nextBefore: null, loadingMore: false, loadMoreError: false };
    }
    const cached = pageCache?.get(cacheKey);
    return cached
      ? { status: 'ready', refreshing: true, items: cached.threads, olderItems: [], hasMore: cached.hasMore, nextBefore: cached.nextBefore, loadingMore: false, loadMoreError: false }
      : { status: 'loading', refreshing: true, items: [], olderItems: [], hasMore: false, nextBefore: null, loadingMore: false, loadMoreError: false };
  });
  const requestSeqRef = useRef(0);
  const loadMoreTokenRef = useRef(0);
  const headInFlightRef = useRef(false);
  const pendingLiveRefreshRef = useRef(false);
  const pendingQueryRef = useRef(false);
  const liveRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rateLimitUntilRef = useRef(0);
  const rateLimitRetriesRef = useRef(0);
  const rateLimitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runHeadFetchRef = useRef<(mode: 'query' | 'live') => void>(() => undefined);
  const liveInvalidationKey = useMemo(
    () => `${botGroupLiveThreadsSignature(threads)}\n${threadReadSignature ?? ''}\n${threadMutationSignature ?? ''}`,
    [threadMutationSignature, threadReadSignature, threads],
  );
  const lastLiveSignatureRef = useRef(liveInvalidationKey);
  const prevFollowedIdsRef = useRef<Set<string> | null>(
    threadReadSignature !== undefined ? botGroupFollowedRootIds(threadReadSignature) : null,
  );
  const pendingNewlyFollowedIdsRef = useRef<Set<string>>(new Set());
  const syncedReadSignatureRef = useRef(threadReadSignature);
  const syncedTailMutationCursorRef = useRef(botGroupThreadTailMutationCursor(threadMutationSignature));
  const fetchedPrKeysRef = useRef<Set<string>>(new Set());
  const inFlightPrKeysRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const searchInputRef = useRef<HTMLInputElement>(null);

  const clearScheduledLiveTimers = useCallback(() => {
    if (liveRefreshTimerRef.current) {
      clearTimeout(liveRefreshTimerRef.current);
      liveRefreshTimerRef.current = null;
    }
    if (rateLimitTimerRef.current) {
      clearTimeout(rateLimitTimerRef.current);
      rateLimitTimerRef.current = null;
    }
  }, []);

  const scheduleAfterRateLimit = useCallback(() => {
    if (!mountedRef.current || !panelShownRef.current || !pendingLiveRefreshRef.current) return;
    if (rateLimitRetriesRef.current > MAX_RATE_LIMIT_LIVE_RETRIES) return;
    const remaining = rateLimitUntilRef.current - Date.now();
    if (remaining <= 0) {
      if (!headInFlightRef.current) {
        pendingLiveRefreshRef.current = false;
        runHeadFetchRef.current('live');
      }
      return;
    }
    if (rateLimitTimerRef.current) return;
    rateLimitTimerRef.current = setTimeout(() => {
      rateLimitTimerRef.current = null;
      if (!mountedRef.current || !panelShownRef.current || !pendingLiveRefreshRef.current) return;
      if (rateLimitRetriesRef.current > MAX_RATE_LIMIT_LIVE_RETRIES) return;
      if (headInFlightRef.current) return;
      if (Date.now() < rateLimitUntilRef.current) {
        scheduleAfterRateLimit();
        return;
      }
      pendingLiveRefreshRef.current = false;
      runHeadFetchRef.current('live');
    }, remaining);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearScheduledLiveTimers();
    };
  }, [clearScheduledLiveTimers]);

  runHeadFetchRef.current = (mode: 'query' | 'live') => {
    if (!serverIndexEnabled) return;
    const listThreads = window.electronAPI?.maker?.chatServer?.listThreads;
    if (!listThreads) return;
    if (mode === 'live') {
      if (!panelShownRef.current || headInFlightRef.current) {
        pendingLiveRefreshRef.current = true;
        return;
      }
      if (Date.now() < rateLimitUntilRef.current) {
        pendingLiveRefreshRef.current = true;
        scheduleAfterRateLimit();
        return;
      }
    } else if (!panelShownRef.current) {
      pendingQueryRef.current = true;
      return;
    }
    const seq = mode === 'query' ? ++requestSeqRef.current : requestSeqRef.current;
    headInFlightRef.current = true;
    pendingLiveRefreshRef.current = false;
    const newlyFollowedSnapshot = mode === 'live' && filter === 'mine' && pendingNewlyFollowedIdsRef.current.size > 0
      ? new Set(pendingNewlyFollowedIdsRef.current)
      : undefined;
    const threadReadChange = { before: syncedReadSignatureRef.current, after: threadReadSignatureRef.current };
    const tailMutationCursorSnapshot = botGroupThreadTailMutationCursor(threadMutationSignatureRef.current);
    const tailMutationChanged = mode === 'live' && tailMutationCursorSnapshot !== syncedTailMutationCursorRef.current;
    const revPrefix = `${groupId}:${historyRevision ?? ''}:`;
    const keyForCache = serverThreadPageCacheKey(groupId, historyRevision, filter);
    if (mode === 'query') {
      pendingQueryRef.current = false;
      rateLimitRetriesRef.current = 0;
      pendingNewlyFollowedIdsRef.current.clear();
      prevFollowedIdsRef.current = threadReadSignatureRef.current !== undefined
        ? botGroupFollowedRootIds(threadReadSignatureRef.current)
        : null;
      syncedReadSignatureRef.current = threadReadChange.after;
      syncedTailMutationCursorRef.current = tailMutationCursorSnapshot;
      if (pageCache) {
        const roomPrefix = `${groupId}:`;
        for (const existingKey of [...pageCache.keys()]) {
          if (existingKey.startsWith(roomPrefix) && !existingKey.startsWith(revPrefix)) {
            pageCache.delete(existingKey);
          }
        }
      }
      const cached = !debouncedQuery ? pageCache?.get(keyForCache) : undefined;
      setServerState(cached
        ? { status: 'ready', refreshing: true, items: cached.threads, olderItems: [], hasMore: cached.hasMore, nextBefore: cached.nextBefore, loadingMore: false, loadMoreError: false }
        : { status: 'loading', refreshing: true, items: [], olderItems: [], hasMore: false, nextBefore: null, loadingMore: false, loadMoreError: false });
    }
    void (async () => {
      try {
        const result = await listThreads({
          groupId,
          scope: filter,
          limit: SERVER_THREAD_PAGE_LIMIT,
          ...(debouncedQuery ? { query: debouncedQuery } : {}),
        });
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        headInFlightRef.current = false;
        if (!result.ok) {
          const retryDeadline = result.retryAt !== undefined && Number.isFinite(result.retryAt)
            ? result.retryAt
            : result.errorCode === 'RATE_LIMITED' ? Date.now() + 5_000 : undefined;
          if (retryDeadline !== undefined) {
            rateLimitUntilRef.current = Math.max(rateLimitUntilRef.current, retryDeadline);
            if (mode === 'live' || pendingLiveRefreshRef.current) {
              rateLimitRetriesRef.current += 1;
              pendingLiveRefreshRef.current = true;
            }
          }
          setServerState(previous => (mode === 'live' && previous.items.length > 0
            ? previous
            : { ...previous, status: 'error', refreshing: false, loadingMore: false }));
        } else {
          rateLimitRetriesRef.current = 0;
          if (!debouncedQuery && pageCache) {
            pageCache.delete(keyForCache);
            pageCache.set(keyForCache, { threads: result.threads, hasMore: result.hasMore, nextBefore: result.nextBefore });
            while (pageCache.size > 24) {
              const oldestKey = pageCache.keys().next().value;
              if (oldestKey === undefined) break;
              pageCache.delete(oldestKey);
            }
          }
          if (mode === 'live') {
            syncedReadSignatureRef.current = threadReadChange.after;
            syncedTailMutationCursorRef.current = tailMutationCursorSnapshot;
            if (newlyFollowedSnapshot) {
              for (const id of newlyFollowedSnapshot) pendingNewlyFollowedIdsRef.current.delete(id);
            }
            const deletedRootIds = botGroupDeletedThreadRootIds(threadMutationSignatureRef.current);
            const mergeOptions = {
              resetPagination: Boolean(debouncedQuery) || tailMutationChanged,
              deletedRootIds,
              newlyFollowedRootIds: newlyFollowedSnapshot,
              threadReadChange,
            };
            setServerState(previous => {
              const merged = mergeBotGroupServerThreadHeadPage(previous, result, mergeOptions);
              if (merged.paginationReset) loadMoreTokenRef.current += 1;
              return {
                ...previous,
                status: 'ready',
                refreshing: false,
                loadingMore: merged.paginationReset ? false : previous.loadingMore,
                items: merged.items,
                olderItems: merged.olderItems,
                hasMore: merged.hasMore,
                nextBefore: merged.nextBefore,
              };
            });
          } else {
            setServerState({
              status: 'ready',
              refreshing: false,
              items: result.threads,
              olderItems: [],
              hasMore: result.hasMore,
              nextBefore: result.nextBefore,
              loadingMore: false,
              loadMoreError: false,
            });
          }
        }
        if (pendingLiveRefreshRef.current && panelShownRef.current) {
          scheduleAfterRateLimit();
        }
      } catch {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        headInFlightRef.current = false;
        setServerState(previous => (mode === 'live' && previous.items.length > 0
          ? previous
          : { ...previous, status: 'error', refreshing: false, loadingMore: false }));
        if (pendingLiveRefreshRef.current && panelShownRef.current) {
          scheduleAfterRateLimit();
        }
      }
    })();
  };

  useEffect(() => {
    if (!serverIndexEnabled) return;
    if (!panelShown) {
      if (liveRefreshTimerRef.current) {
        clearTimeout(liveRefreshTimerRef.current);
        liveRefreshTimerRef.current = null;
        pendingLiveRefreshRef.current = true;
      }
      if (rateLimitTimerRef.current) {
        clearTimeout(rateLimitTimerRef.current);
        rateLimitTimerRef.current = null;
      }
      return;
    }
    if (pendingQueryRef.current) {
      runHeadFetchRef.current('query');
      return;
    }
    if (pendingLiveRefreshRef.current && !headInFlightRef.current) {
      scheduleAfterRateLimit();
    }
  }, [panelShown, scheduleAfterRateLimit, serverIndexEnabled]);

  useEffect(() => {
    if (!serverIndexEnabled) return;
    if (threadReadSignature !== undefined) {
      const nextFollowed = botGroupFollowedRootIds(threadReadSignature);
      if (prevFollowedIdsRef.current !== null) {
        for (const id of nextFollowed) {
          if (!prevFollowedIdsRef.current.has(id)) pendingNewlyFollowedIdsRef.current.add(id);
        }
      }
      prevFollowedIdsRef.current = nextFollowed;
    }
    if (lastLiveSignatureRef.current === liveInvalidationKey) return;
    lastLiveSignatureRef.current = liveInvalidationKey;
    rateLimitRetriesRef.current = 0;
    if (!panelShownRef.current || headInFlightRef.current) {
      pendingLiveRefreshRef.current = true;
      return;
    }
    if (Date.now() < rateLimitUntilRef.current) {
      pendingLiveRefreshRef.current = true;
      scheduleAfterRateLimit();
      return;
    }
    if (liveRefreshTimerRef.current) return;
    liveRefreshTimerRef.current = setTimeout(() => {
      liveRefreshTimerRef.current = null;
      runHeadFetchRef.current('live');
    }, 150);
  }, [liveInvalidationKey, scheduleAfterRateLimit, serverIndexEnabled, threadReadSignature]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!serverIndexEnabled || !trimmed) {
      setDebouncedQuery(trimmed);
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), SERVER_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, serverIndexEnabled]);

  useEffect(() => {
    if (!serverIndexEnabled) return;
    clearScheduledLiveTimers();
    loadMoreTokenRef.current += 1;
    runHeadFetchRef.current('query');
    return () => {
      clearScheduledLiveTimers();
      requestSeqRef.current += 1;
      loadMoreTokenRef.current += 1;
      headInFlightRef.current = false;
      pendingLiveRefreshRef.current = false;
      pendingQueryRef.current = false;
      rateLimitRetriesRef.current = 0;
    };
  }, [clearScheduledLiveTimers, debouncedQuery, filter, groupId, historyRevision, pageCache, reloadNonce, serverIndexEnabled]);

  const handleLoadMore = useCallback(async () => {
    if (!panelShownRef.current) return;
    if (!serverIndexEnabled || serverState.refreshing || !serverState.hasMore || !serverState.nextBefore || serverState.loadingMore) return;
    const listThreads = window.electronAPI?.maker?.chatServer?.listThreads;
    if (!listThreads) return;
    const seq = requestSeqRef.current;
    const loadMoreToken = ++loadMoreTokenRef.current;
    const cursor = serverState.nextBefore;
    setServerState(previous => ({ ...previous, loadingMore: true, loadMoreError: false }));
    try {
      const result = await listThreads({
        groupId,
        scope: filter,
        before: cursor,
        limit: SERVER_THREAD_PAGE_LIMIT,
        ...(debouncedQuery ? { query: debouncedQuery } : {}),
      });
      if (!mountedRef.current || seq !== requestSeqRef.current || loadMoreToken !== loadMoreTokenRef.current) return;
      if (!result.ok) {
        const retryDeadline = result.retryAt !== undefined && Number.isFinite(result.retryAt)
          ? result.retryAt
          : result.errorCode === 'RATE_LIMITED' ? Date.now() + 5_000 : undefined;
        if (retryDeadline !== undefined) {
          rateLimitUntilRef.current = Math.max(rateLimitUntilRef.current, retryDeadline);
        }
        setServerState(previous => (previous.loadingMore && previous.nextBefore === cursor
          ? { ...previous, loadingMore: false, loadMoreError: true }
          : previous));
        return;
      }
      setServerState(previous => {
        if (!previous.loadingMore || previous.nextBefore !== cursor) return previous;
        const seen = new Set(previous.items.map(item => item.rootId));
        const appended = result.threads.filter(item => !seen.has(item.rootId));
        return {
          ...previous,
          status: 'ready',
          items: [...previous.items, ...appended],
          olderItems: [...previous.olderItems, ...appended],
          hasMore: result.hasMore,
          nextBefore: result.nextBefore,
          loadingMore: false,
          loadMoreError: false,
        };
      });
      setOlderExpandedOverride(true);
    } catch {
      if (!mountedRef.current || seq !== requestSeqRef.current || loadMoreToken !== loadMoreTokenRef.current) return;
      setServerState(previous => (previous.loadingMore && previous.nextBefore === cursor
        ? { ...previous, loadingMore: false, loadMoreError: true }
        : previous));
    }
  }, [debouncedQuery, filter, groupId, serverIndexEnabled, serverState.hasMore, serverState.loadingMore, serverState.nextBefore, serverState.refreshing]);

  const options = useMemo<readonly SegmentedOption<BotGroupThreadFilter>[]>(() => [
    { value: 'mine', label: t(key('filterMine')) },
    { value: 'all', label: t(key('filterAll')) },
  ], [t]);

  useEffect(() => {
    setLocalFollowOverrides(previous => {
      if (previous.size === 0) return previous;
      let changed = false;
      const next = new Map(previous);
      for (const [rootId, entry] of next) {
        if (entry.baseSignature !== threadReadSignature) {
          next.delete(rootId);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [threadReadSignature]);

  const activeFollowOverrides = useMemo<ReadonlyMap<string, boolean> | undefined>(() => {
    if (localFollowOverrides.size === 0) return undefined;
    const map = new Map<string, boolean>();
    for (const [rootId, entry] of localFollowOverrides) {
      if (entry.baseSignature === threadReadSignature) map.set(rootId, entry.following);
    }
    return map.size > 0 ? map : undefined;
  }, [localFollowOverrides, threadReadSignature]);

  const effectiveThreads = useMemo<readonly BotGroupThreadSummary[]>(() => {
    if (!serverIndexEnabled) return threads;
    if (serverState.items.length > 0 || serverState.status === 'ready') {
      return mergeBotGroupLiveThreadOverlay(serverState.items, threads, filter, !debouncedQuery, threadReadSignature, activeFollowOverrides, threadMutationSignature);
    }
    if (!debouncedQuery && (serverState.status === 'loading' || (serverState.status === 'error' && threads.length > 0))) {
      return threads;
    }
    return [];
  }, [activeFollowOverrides, debouncedQuery, filter, serverIndexEnabled, serverState.items, serverState.status, threadMutationSignature, threadReadSignature, threads]);

  const mentionReads = useMemo(
    () => filter === 'mine' && panelShown ? botGroupThreadMentionReads(threadReadSignature, threads) : undefined,
    [filter, panelShown, threadReadSignature, threads],
  );
  const runningIds = useMemo(() => runningBotGroupThreadIds(panelShown ? round : undefined), [panelShown, round]);
  const { unread, recent } = useMemo(() => {
    if (serverIndexEnabled && debouncedQuery) {
      return filterBotGroupThreads(effectiveThreads, 'all', '');
    }
    const rows = includeRunningThreadRoots(effectiveThreads, runningIds, messages, {
      selfActorId, threadReadSignature, followOverrides: activeFollowOverrides,
    });
    return filterBotGroupThreads(rows, filter, query);
  }, [debouncedQuery, effectiveThreads, filter, messages, query, runningIds, selfActorId, serverIndexEnabled, threadReadSignature, activeFollowOverrides]);
  const totalShown = unread.length + recent.length;
  const effectiveSyncing = serverIndexEnabled
    ? serverState.status === 'loading' || query.trim() !== debouncedQuery
    : syncing;

  const weekStart = new Date();
  const dayStart = weekStart.setHours(0, 0, 0, 0);
  const cutoff = weekStart.setDate(weekStart.getDate() - 6);
  const searching = query.trim().length > 0;
  const sections = useMemo(() => {
    const today: BotGroupThreadSummary[] = [];
    const week: BotGroupThreadSummary[] = [];
    const older: BotGroupThreadSummary[] = [];
    for (const thread of recent) {
      const activity = botGroupThreadActivityAt(thread);
      if (activity >= dayStart) today.push(thread);
      else if (activity >= cutoff) week.push(thread);
      else older.push(thread);
    }
    return [
      { label: key('listNews'), rows: unread, older: false },
      { label: 'ccAgent.sidebar.dateGroup.today', rows: today, older: false },
      { label: 'menubar.fact.last7Days', rows: week, older: false },
      { label: 'ccAgent.sidebar.dateGroup.older', rows: older, older: true },
    ].filter(section => section.rows.length);
  }, [cutoff, dayStart, recent, unread]);
  const hasRecent = sections.some(section => !section.older);
  const olderOpen = olderExpandedOverride ?? !hasRecent;
  const showOlder = olderOpen || searching;
  const visiblePrs = useMemo(() => {
    const map = new Map<string, PrIdentity>();
    for (const thread of sections.flatMap(section => section.older && !showOlder ? [] : section.rows)) {
      const { pr } = pickBotGroupThreadDisplayRefs(thread.refs);
      if (!pr) continue;
      const identity = toPrIdentity(pr);
      const statusKey = prStatusKey(identity);
      if (!map.has(statusKey)) map.set(statusKey, identity);
      if (map.size >= MAX_TASK_STATUS_QUERIES) break;
    }
    return map;
  }, [sections, showOlder]);
  const visiblePrsRef = useRef(visiblePrs);
  visiblePrsRef.current = visiblePrs;
  const visiblePrKey = useMemo(() => [...visiblePrs.keys()].join(','), [visiblePrs]);

  useEffect(() => {
    const getPrStatuses = window.electronAPI?.gitContext?.getPrStatuses;
    const currentPrs = visiblePrsRef.current;
    if (!visible || !getPrStatuses || currentPrs.size === 0) return;
    const pending: Array<{ key: string; identity: PrIdentity }> = [];
    for (const [statusKey, identity] of currentPrs) {
      if (fetchedPrKeysRef.current.has(statusKey) || inFlightPrKeysRef.current.has(statusKey)) continue;
      inFlightPrKeysRef.current.add(statusKey);
      pending.push({ key: statusKey, identity });
    }
    if (pending.length === 0) return;
    void (async () => {
      for (let i = 0; i < pending.length; i += MAX_STATUS_BATCH) {
        if (!mountedRef.current) return;
        if (!visibleRef.current) {
          for (const item of pending.slice(i)) inFlightPrKeysRef.current.delete(item.key);
          return;
        }
        const batch = pending.slice(i, i + MAX_STATUS_BATCH);
        try {
          const raw = await getPrStatuses(batch.map(item => prStatusQuery(item.identity)));
          if (!mountedRef.current) return;
          if (Array.isArray(raw)) {
            const results = raw as PrStatusResult[];
            for (const item of batch) fetchedPrKeysRef.current.add(item.key);
            setPrStatuses(prev => {
              const next = new Map(prev);
              for (const result of results) {
                if (!result || typeof result !== 'object') continue;
                next.set(prStatusKey(result), result);
              }
              return next;
            });
          }
        } catch {
        } finally {
          for (const item of batch) inFlightPrKeysRef.current.delete(item.key);
        }
      }
    })();
  }, [visible, visiblePrKey]);

  const toggleFollow = async (thread: BotGroupThreadSummary) => {
    if (thread.following === undefined || togglingIds.has(thread.rootId)) return;
    const api = window.electronAPI?.maker?.chatServer;
    if (!api?.followThread) return;
    const requestGroupId = groupId;
    const baseSignature = threadReadSignatureRef.current;
    setTogglingIds(previous => new Set([...previous, thread.rootId]));
    try {
      const result = await api.followThread({ groupId: requestGroupId, rootId: thread.rootId, following: !thread.following });
      if (!mountedRef.current || groupIdRef.current !== requestGroupId) return;
      if (!result.ok) toast.error(t(chatErrorKey(result.errorCode)));
      else {
        const readStateAdvanced = threadReadSignatureRef.current !== baseSignature;
        if (serverIndexEnabled && !readStateAdvanced) {
          setLocalFollowOverrides(previous => {
            const next = new Map(previous);
            next.set(thread.rootId, { following: result.following, baseSignature });
            return next;
          });
          setServerState(previous => ({
            ...previous,
            items: previous.items.map(item => item.rootId === thread.rootId ? { ...item, following: result.following } : item),
            olderItems: previous.olderItems.map(item => item.rootId === thread.rootId ? { ...item, following: result.following } : item),
          }));
          if (pageCache) {
            for (const scope of ['mine', 'all'] as const) {
              const scopeCacheKey = serverThreadPageCacheKey(requestGroupId, historyRevisionRef.current, scope);
              const entry = pageCache.get(scopeCacheKey);
              if (entry) {
                pageCache.set(scopeCacheKey, {
                  ...entry,
                  threads: entry.threads.map(item => item.rootId === thread.rootId ? { ...item, following: result.following } : item),
                });
              }
            }
          }
        }
        onRefresh?.();
      }
    } catch {
      if (mountedRef.current && groupIdRef.current === requestGroupId) {
        toast.error(t('bots.groupChat.server.requestFailed'));
      }
    } finally {
      if (mountedRef.current) {
        setTogglingIds(previous => {
          const next = new Set(previous);
          next.delete(thread.rootId);
          return next;
        });
      }
    }
  };

  const emptyKey = query.trim()
    ? 'indexEmptySearch'
    : filter === 'mine'
      ? 'indexEmptyMine'
      : 'indexEmptyAll';

  return (
    <ThreadPanel
      inlineActions={false}
      embedded={embedded}
      title={t(key('indexTitle'))}
      resize={resize}
      onClose={onClose}
    >
      <div
        data-testid="bot-group-thread-list-panel"
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex shrink-0 flex-col gap-2.5 border-b border-[var(--border-default)] px-4 pb-3 pt-3">
          <SegmentedControl
            role="tablist"
            fullWidth
            value={filter}
            options={options}
            onValueChange={onFilterChange}
            aria-label={t(key('filterAria'))}
          />
          <div className="relative flex items-center">
            <Search
              size={14}
              aria-hidden
              className="pointer-events-none absolute left-3 text-[var(--text-tertiary)]"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={t(key('searchPlaceholder'))}
              aria-label={t(key('searchPlaceholder'))}
              data-testid="bot-group-thread-search"
              className={cn(
                'h-8 w-full rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] pl-8 pr-7 text-13 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)]',
                FOCUS,
              )}
            />
            {query ? (
              <button
                type="button"
                aria-label={t(key('clearSearch'))}
                onClick={() => { setQuery(''); searchInputRef.current?.focus(); }}
                className={cn(
                  'absolute right-1.5 flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  FOCUS,
                )}
              >
                <X size={12} aria-hidden />
              </button>
            ) : null}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {totalShown === 0 && effectiveSyncing ? (
            <div data-testid="bot-group-thread-syncing" className="flex flex-col items-center justify-center px-6 py-12 text-center">
              <Spinner size={18} className="text-[var(--text-tertiary)]" />
              <p className="mt-2.5 text-13 text-[var(--text-secondary)]">
                {t(key('syncingHistory'))}
              </p>
            </div>
          ) : totalShown === 0 && serverIndexEnabled && serverState.status === 'error' ? (
            <div data-testid="bot-group-thread-load-error" className="flex flex-col items-center justify-center px-6 py-12 text-center">
              <MessagesSquare size={22} aria-hidden className="text-[var(--text-tertiary)]" />
              <Button
                type="button"
                variant="secondary"
                tone="quiet"
                size="sm"
                className="mt-3"
                data-testid="bot-group-thread-retry"
                onClick={() => setReloadNonce(n => n + 1)}
              >
                {t(key('loadFailed'))}
              </Button>
            </div>
          ) : totalShown === 0 ? (
            <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
              <MessagesSquare size={22} aria-hidden className="text-[var(--text-tertiary)]" />
              <p className="mt-2.5 text-13 text-[var(--text-secondary)]">
                {t(key(emptyKey))}
              </p>
              {!query.trim() && filter !== 'all' && (serverIndexEnabled || threads.length > 0) ? (
                <Button
                  type="button"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  className="mt-3"
                  onClick={() => onFilterChange('all')}
                >
                  {t(key('viewAllThreads'))}
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {sections.map(section => (
                <section key={section.label}>
                  {section.older && !searching ? (
                    <button
                      type="button"
                      aria-expanded={olderOpen}
                      onClick={() => setOlderExpandedOverride(!olderOpen)}
                      className={cn('flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-12 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]', FOCUS)}
                    >
                      <ChevronRight size={13} aria-hidden className={olderOpen ? 'rotate-90' : undefined} />
                      {t(section.label)}
                      <span className="tabular-nums">{section.rows.length}</span>
                    </button>
                  ) : (
                    <h3 className="px-2.5 py-1 text-12 font-medium text-[var(--text-tertiary)]">{t(section.label)}</h3>
                  )}
                  {(!section.older || showOlder) && section.rows.map(thread => (
                    <ThreadIndexRow
                      groupId={groupId}
                      key={thread.rootId}
                      thread={thread}
                      members={members}
                      prStatuses={prStatuses}
                      isDark={isDark}
                      togglingFollow={togglingIds.has(thread.rootId)}
                      preview={botGroupThreadPreview(thread, filter, mentionReads)}
                      running={runningIds.has(thread.rootId)}
                      onOpen={onOpenThread}
                      onToggleFollow={thread.following !== undefined ? () => void toggleFollow(thread) : undefined}
                      onLocateRoot={onLocateRoot ? () => onLocateRoot(thread.rootId) : undefined}
                    />
                  ))}
                </section>
              ))}
              {serverIndexEnabled && serverState.loadMoreError ? (
                <div className="flex items-center justify-center px-3 py-2.5">
                  <Button
                    type="button"
                    variant="secondary"
                    tone="quiet"
                    size="sm"
                    data-testid="bot-group-thread-load-more-retry"
                    onClick={() => void handleLoadMore()}
                  >
                    {t(key('loadFailed'))}
                  </Button>
                </div>
              ) : serverIndexEnabled && serverState.loadingMore ? (
                <div data-testid="bot-group-thread-loading-more" className="flex items-center justify-center gap-1.5 px-3 py-3 text-12 text-[var(--text-tertiary)]">
                  <Spinner size={12} />
                  <span>{t(key('loadingMore'))}</span>
                </div>
              ) : serverIndexEnabled && serverState.hasMore && serverState.nextBefore ? (
                <div className="flex items-center justify-center px-3 py-2.5">
                  <Button
                    type="button"
                    variant="secondary"
                    tone="quiet"
                    size="sm"
                    className="w-full"
                    disabled={serverState.refreshing}
                    data-testid="bot-group-thread-load-more"
                    onClick={() => void handleLoadMore()}
                  >
                    {t(key('loadMore'))}
                  </Button>
                </div>
              ) : serverIndexEnabled && serverState.status === 'error' ? (
                <div className="flex items-center justify-center px-3 py-2.5">
                  <Button
                    type="button"
                    variant="secondary"
                    tone="quiet"
                    size="sm"
                    data-testid="bot-group-thread-retry"
                    onClick={() => setReloadNonce(n => n + 1)}
                  >
                    {t(key('loadFailed'))}
                  </Button>
                </div>
              ) : effectiveSyncing ? (
                <div data-testid="bot-group-thread-syncing" className="flex items-center justify-center gap-1.5 px-3 py-3 text-12 text-[var(--text-tertiary)]">
                  <Spinner size={12} />
                  <span>{t(key('syncingHistory'))}</span>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </ThreadPanel>
  );
}
