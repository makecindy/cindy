import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, StyleSheet, View } from 'react-native';
import { BellRing, CircleDot, GitPullRequest, Lock, MessagesSquare, Search, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useGroupPluginSummary } from './useGroupPluginPreview';
import {
  botGroupDeletedThreadRootIds,
  botGroupFollowedRootIds,
  botGroupLiveThreadsSignature,
  botGroupThreadTailMutationCursor,
  botGroupThreadMentionReads,
  mergeBotGroupLiveThreadOverlay,
  mergeBotGroupServerThreadHeadPage,
  type BotGroupMessageView,
  type BotGroupRoundView,
  type BotGroupThreadSummary,
} from '@cindy/maker-shared/botGroupChat';
import { chatRateLimitDeadline, type ChatThreadListOptions, type ChatThreadListPage } from '@/chat/chatServerClient';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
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
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { formatShortMonthDay } from '@/i18n/dateFormatters';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { BotGroupAvatar } from './BotGroupAvatars';
import type { BotGroupIdentityLookup } from './BotGroupPlan';
import { CompanionSheet } from './CompanionSheet';
import { FileBrowserSegmentedControl, type FileBrowserSegmentOption } from './FileBrowserSegmentedControl';

const key = (name: string) => `groupChat.thread.${name}`;
const MAX_RATE_LIMIT_LIVE_RETRIES = 2;

function formatCompactTime(at: number, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (!at) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60_000));
  if (minutes < 60) return t(key('lastMinutes'), { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(key('lastHours'), { count: hours });
  return formatShortMonthDay(new Date(at));
}

type ThreadRowProps = {
  thread: BotGroupThreadSummary;
  preview: ReturnType<typeof botGroupThreadPreview>;
  running: boolean;
  timeText: string;
  identityFor: BotGroupIdentityLookup;
  onOpen(rootId: string, focusMessageId?: string): void;
};
type ThreadRowData = Pick<ThreadRowProps, 'thread' | 'preview' | 'running' | 'timeText'>;

const ThreadRow = memo(function ThreadRow({ thread, preview, running, timeText, identityFor, onOpen }: ThreadRowProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const actionable = isBotGroupThreadActionable(thread);
  const openThread = () => onOpen(thread.rootId, preview?.focusMessageId);
  const runningLabel = t('groupChat.task.live.running');
  const replyText = useGroupPluginSummary(preview?.text ?? '');
  const snippet = preview
    ? [preview.authorName, replyText || t(key('emptyReply'))].filter(Boolean).join(' · ')
    : running ? runningLabel : t(key('replyCount'), { count: thread.replyCount });
  const { issue, pr } = pickBotGroupThreadDisplayRefs(thread.refs);
  const rootTitle = useGroupPluginSummary(thread.rootDeleted ? t('groupChat.thread.rootDeletedReadOnly') : formatBotGroupThreadRootTitle(thread, {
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
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        testID={`botGroup.threadIndex.row.${thread.rootId}`}
        onPress={openThread}
        style={({ pressed }) => [styles.rowBody, pressed && styles.rowPressed]}
      >
        <View style={styles.rowHeader}>
          {running ? (
            <ActivityIndicator size="small" color={colors.textSecondary} accessibilityLabel={runningLabel} />
          ) : <BotGroupAvatar
            deviceId=""
            online
            identity={identityFor(thread.rootAuthorBotId ?? '', thread.rootAuthorName || '?')}
            size={iconSize.lg}
          />}
          <Text numberOfLines={1} style={[styles.rootText, actionable && styles.rootTextUnread]}>
            {rootTitle}
          </Text>
          {thread.following ? <BellRing size={iconSize.xs} color={colors.textTertiary} /> : null}
          {thread.locked ? <Lock size={iconSize.xs} color={colors.textTertiary} testID={`botGroup.threadIndex.locked.${thread.rootId}`} /> : null}
          {actionable ? (
            <View style={styles.unreadWrap}>
              {thread.unread.mentioned ? <Text style={styles.unreadText}>{t(key('mentioned'))}</Text> : null}
              <View style={styles.unreadDot} />
              <Text accessibilityLabel={t(key('newReplies'), { count: thread.unread.count })} style={styles.unreadText}>
                {thread.unread.count}
              </Text>
            </View>
          ) : null}
          {timeText ? <Text style={styles.timeText}>{timeText}</Text> : null}
        </View>
      </Pressable>

      <View style={styles.metaRow}>
        <Pressable accessibilityRole="button" onPress={openThread} style={styles.metaMain}>
          <Text numberOfLines={1} style={styles.snippet}>{snippet}</Text>
        </Pressable>
        {(issue || pr) ? (
          <View style={styles.trailingMeta}>
            {issue ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`${issue.owner}/${issue.repo}${botGroupCodeRefLabel(issue)}`}
                testID={`botGroup.threadIndex.ref.issue.${thread.rootId}`}
                onPress={() => { void Linking.openURL(issue.url); }}
                hitSlop={6}
                style={({ pressed }) => [styles.codeRef, pressed && styles.codeRefPressed]}
              >
                <CircleDot size={iconSize.xs} color={colors.textTertiary} />
                <Text style={styles.codeRefText}>{botGroupCodeRefLabel(issue)}</Text>
              </Pressable>
            ) : null}
            {pr ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`${pr.owner}/${pr.repo}${botGroupCodeRefLabel(pr)}`}
                testID={`botGroup.threadIndex.ref.pr.${thread.rootId}`}
                onPress={() => { void Linking.openURL(pr.url); }}
                hitSlop={6}
                style={({ pressed }) => [styles.codeRef, pressed && styles.codeRefPressed]}
              >
                <GitPullRequest size={iconSize.xs} color={colors.textTertiary} />
                <Text style={styles.codeRefText}>{botGroupCodeRefLabel(pr)}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});

const SERVER_THREAD_PAGE_LIMIT = 20;
const SERVER_SEARCH_DEBOUNCE_MS = 200;

export function BotGroupThreadListSheet({
  visible,
  groupId,
  historyRevision,
  threadReadSignature,
  threadMutationSignature,
  threads,
  messages,
  selfActorId,
  round,
  filter,
  onFilterChange,
  syncing = false,
  listThreads,
  identityFor,
  onSelect,
  onClose,
  onClosed,
}: {
  visible: boolean;
  groupId?: string;
  historyRevision?: string;
  threadReadSignature?: string;
  threadMutationSignature?: string;
  threads: readonly BotGroupThreadSummary[];
  messages?: readonly BotGroupMessageView[];
  selfActorId?: string;
  round?: BotGroupRoundView;
  filter: BotGroupThreadFilter;
  onFilterChange(next: BotGroupThreadFilter): void;
  syncing?: boolean;
  listThreads?: (options?: Omit<ChatThreadListOptions, 'members'>, signal?: AbortSignal) => Promise<ChatThreadListPage>;
  identityFor: BotGroupIdentityLookup;
  onSelect(rootId: string, focusMessageId?: string): void;
  onClose(): void;
  onClosed?(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const serverIndexEnabled = typeof listThreads === 'function';
  const pageCacheRef = useRef<Map<string, ChatThreadListPage>>(new Map());
  const requestSeqRef = useRef(0);
  const loadMoreTokenRef = useRef(0);
  const headControllerRef = useRef<AbortController | null>(null);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const headInFlightRef = useRef(false);
  const pendingLiveRefreshRef = useRef(false);
  const liveRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rateLimitUntilRef = useRef(0);
  const rateLimitRetriesRef = useRef(0);
  const rateLimitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [appActive, setAppActive] = useState(() => getEffectiveAppState() === 'active');
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const activeVisible = visible && appActive;
  const activeVisibleRef = useRef(activeVisible);
  activeVisibleRef.current = activeVisible;
  const threadMutationSignatureRef = useRef(threadMutationSignature);
  threadMutationSignatureRef.current = threadMutationSignature;
  const pendingQueryRef = useRef(false);
  const runHeadFetchRef = useRef<(mode: 'query' | 'live') => void>(() => undefined);

  useEffect(() => {
    setAppActive(getEffectiveAppState() === 'active');
    const sub = subscribeAppForegroundState(nextState => {
      setAppActive(nextState === 'active');
    });
    return () => sub.remove();
  }, []);
  const [serverState, setServerState] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    refreshing: boolean;
    items: BotGroupThreadSummary[];
    olderItems: BotGroupThreadSummary[];
    hasMore: boolean;
    nextBefore: string | null;
    loadingMore: boolean;
    loadMoreError: boolean;
  }>({ status: 'idle', refreshing: false, items: [], olderItems: [], hasMore: false, nextBefore: null, loadingMore: false, loadMoreError: false });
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
    if (!activeVisibleRef.current || !pendingLiveRefreshRef.current) return;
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
      if (!activeVisibleRef.current || !pendingLiveRefreshRef.current || headInFlightRef.current) return;
      if (rateLimitRetriesRef.current > MAX_RATE_LIMIT_LIVE_RETRIES) return;
      if (Date.now() < rateLimitUntilRef.current) {
        scheduleAfterRateLimit();
        return;
      }
      pendingLiveRefreshRef.current = false;
      runHeadFetchRef.current('live');
    }, remaining);
  }, []);

  useEffect(() => {
    setQuery('');
    setDebouncedQuery('');
  }, [groupId]);

  runHeadFetchRef.current = (mode: 'query' | 'live') => {
    if (!visibleRef.current || !serverIndexEnabled || !listThreads) return;
    if (mode === 'live') {
      if (!activeVisibleRef.current || headInFlightRef.current) {
        pendingLiveRefreshRef.current = true;
        return;
      }
      if (Date.now() < rateLimitUntilRef.current) {
        pendingLiveRefreshRef.current = true;
        scheduleAfterRateLimit();
        return;
      }
    } else if (!activeVisibleRef.current) {
      pendingQueryRef.current = true;
      return;
    }
    const threadReadChange = { before: syncedReadSignatureRef.current, after: threadReadSignature };
    const tailMutationCursorSnapshot = botGroupThreadTailMutationCursor(threadMutationSignatureRef.current);
    const tailMutationChanged = mode === 'live' && tailMutationCursorSnapshot !== syncedTailMutationCursorRef.current;
    if (mode === 'query') {
      pendingQueryRef.current = false;
      rateLimitRetriesRef.current = 0;
      pendingNewlyFollowedIdsRef.current.clear();
      prevFollowedIdsRef.current = threadReadSignature !== undefined
        ? botGroupFollowedRootIds(threadReadSignature)
        : null;
      syncedReadSignatureRef.current = threadReadChange.after;
      syncedTailMutationCursorRef.current = tailMutationCursorSnapshot;
      headControllerRef.current?.abort();
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
    }
    const seq = mode === 'query' ? ++requestSeqRef.current : requestSeqRef.current;
    const controller = new AbortController();
    headControllerRef.current = controller;
    headInFlightRef.current = true;
    pendingLiveRefreshRef.current = false;
    const newlyFollowedSnapshot = mode === 'live' && filter === 'mine' && pendingNewlyFollowedIdsRef.current.size > 0
      ? new Set(pendingNewlyFollowedIdsRef.current)
      : undefined;
    const roomPrefix = `${groupId ?? ''}:`;
    const revPrefix = `${roomPrefix}${historyRevision ?? ''}:`;
    const cacheKey = `${revPrefix}${filter}`;
    if (mode === 'query') {
      for (const existingKey of [...pageCacheRef.current.keys()]) {
        if (existingKey.startsWith(roomPrefix) && !existingKey.startsWith(revPrefix)) {
          pageCacheRef.current.delete(existingKey);
        }
      }
      const cached = !debouncedQuery ? pageCacheRef.current.get(cacheKey) : undefined;
      setServerState(cached
        ? { status: 'ready', refreshing: true, items: cached.threads, olderItems: [], hasMore: cached.hasMore, nextBefore: cached.nextBefore, loadingMore: false, loadMoreError: false }
        : { status: 'loading', refreshing: true, items: [], olderItems: [], hasMore: false, nextBefore: null, loadingMore: false, loadMoreError: false });
    }
    void listThreads({
      scope: filter,
      limit: SERVER_THREAD_PAGE_LIMIT,
      ...(debouncedQuery ? { query: debouncedQuery } : {}),
    }, controller.signal)
      .then(result => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        headInFlightRef.current = false;
        rateLimitRetriesRef.current = 0;
        if (headControllerRef.current === controller) headControllerRef.current = null;
        if (!debouncedQuery) {
          pageCacheRef.current.delete(cacheKey);
          pageCacheRef.current.set(cacheKey, result);
          while (pageCacheRef.current.size > 24) {
            const oldestKey = pageCacheRef.current.keys().next().value;
            if (oldestKey === undefined) break;
            pageCacheRef.current.delete(oldestKey);
          }
        }
        if (mode === 'live') {
          syncedReadSignatureRef.current = threadReadChange.after;
          syncedTailMutationCursorRef.current = tailMutationCursorSnapshot;
          if (newlyFollowedSnapshot) {
            for (const id of newlyFollowedSnapshot) pendingNewlyFollowedIdsRef.current.delete(id);
          }
          if (!result.hasMore) {
            loadMoreControllerRef.current?.abort();
            loadMoreControllerRef.current = null;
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
            if (merged.paginationReset) {
              loadMoreTokenRef.current += 1;
              loadMoreControllerRef.current?.abort();
              loadMoreControllerRef.current = null;
            }
            return {
              ...previous,
              status: 'ready',
              refreshing: false,
              loadingMore: merged.paginationReset ? false : previous.loadingMore,
              loadMoreError: previous.loadMoreError && !merged.paginationReset && previous.nextBefore === merged.nextBefore,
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
        if (pendingLiveRefreshRef.current && activeVisibleRef.current) {
          scheduleAfterRateLimit();
        }
      })
      .catch(error => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        headInFlightRef.current = false;
        if (headControllerRef.current === controller) headControllerRef.current = null;
        const deadline = chatRateLimitDeadline(error);
        if (deadline !== undefined) {
          rateLimitUntilRef.current = Math.max(rateLimitUntilRef.current, deadline);
          if (mode === 'live' || pendingLiveRefreshRef.current) {
            rateLimitRetriesRef.current += 1;
            pendingLiveRefreshRef.current = true;
          }
        }
        setServerState(previous => (mode === 'live' && previous.items.length > 0
          ? previous
          : { ...previous, status: 'error', refreshing: false, loadingMore: false }));
        if (pendingLiveRefreshRef.current && activeVisibleRef.current) {
          scheduleAfterRateLimit();
        }
      });
  };

  useEffect(() => {
    if (!visible || !serverIndexEnabled) return;
    if (!appActive) {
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
  }, [appActive, scheduleAfterRateLimit, serverIndexEnabled, visible]);

  useEffect(() => {
    if (!visible || !serverIndexEnabled) {
      lastLiveSignatureRef.current = liveInvalidationKey;
      pendingNewlyFollowedIdsRef.current.clear();
      prevFollowedIdsRef.current = threadReadSignature !== undefined
        ? botGroupFollowedRootIds(threadReadSignature)
        : null;
      syncedReadSignatureRef.current = threadReadSignature;
      syncedTailMutationCursorRef.current = botGroupThreadTailMutationCursor(threadMutationSignature);
      return;
    }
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
    if (!activeVisibleRef.current || headInFlightRef.current) {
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
  }, [liveInvalidationKey, scheduleAfterRateLimit, serverIndexEnabled, threadReadSignature, visible]);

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
    clearScheduledLiveTimers();
    if (!visible || !serverIndexEnabled || !listThreads) {
      headControllerRef.current?.abort();
      headControllerRef.current = null;
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      requestSeqRef.current += 1;
      loadMoreTokenRef.current += 1;
      headInFlightRef.current = false;
      pendingLiveRefreshRef.current = false;
      pendingQueryRef.current = false;
      rateLimitRetriesRef.current = 0;
      setServerState(previous => (previous.refreshing || previous.loadingMore
        ? { ...previous, refreshing: false, loadingMore: false }
        : previous));
      return;
    }
    loadMoreTokenRef.current += 1;
    runHeadFetchRef.current('query');
    return () => {
      clearScheduledLiveTimers();
      headControllerRef.current?.abort();
      headControllerRef.current = null;
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      requestSeqRef.current += 1;
      loadMoreTokenRef.current += 1;
      headInFlightRef.current = false;
      pendingLiveRefreshRef.current = false;
      pendingQueryRef.current = false;
      rateLimitRetriesRef.current = 0;
    };
  }, [clearScheduledLiveTimers, debouncedQuery, filter, groupId, historyRevision, listThreads, reloadNonce, serverIndexEnabled, visible]);

  const handleLoadMore = useCallback(() => {
    if (!serverIndexEnabled || !listThreads || serverState.refreshing || !serverState.hasMore || !serverState.nextBefore || serverState.loadingMore) return;
    const seq = requestSeqRef.current;
    const loadMoreToken = ++loadMoreTokenRef.current;
    const cursor = serverState.nextBefore;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setServerState(previous => ({ ...previous, loadingMore: true, loadMoreError: false }));
    void listThreads({
      scope: filter,
      before: cursor,
      limit: SERVER_THREAD_PAGE_LIMIT,
      ...(debouncedQuery ? { query: debouncedQuery } : {}),
    }, controller.signal)
      .then(result => {
        if (controller.signal.aborted || seq !== requestSeqRef.current || loadMoreToken !== loadMoreTokenRef.current) return;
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
      })
      .catch(error => {
        if (controller.signal.aborted || seq !== requestSeqRef.current || loadMoreToken !== loadMoreTokenRef.current) return;
        const deadline = chatRateLimitDeadline(error);
        if (deadline !== undefined) {
          rateLimitUntilRef.current = Math.max(rateLimitUntilRef.current, deadline);
        }
        setServerState(previous => (previous.loadingMore && previous.nextBefore === cursor
          ? { ...previous, loadingMore: false, loadMoreError: true }
          : previous));
      });
  }, [debouncedQuery, filter, listThreads, serverIndexEnabled, serverState.hasMore, serverState.loadingMore, serverState.nextBefore, serverState.refreshing]);

  useEffect(() => () => {
    headControllerRef.current?.abort();
    loadMoreControllerRef.current?.abort();
  }, []);

  const options = useMemo<readonly FileBrowserSegmentOption<BotGroupThreadFilter>[]>(() => [
    { value: 'mine', label: t(key('filterMine')), testID: 'botGroup.threadIndex.filter.mine' },
    { value: 'all', label: t(key('filterAll')), testID: 'botGroup.threadIndex.filter.all' },
  ], [t]);

  const effectiveThreads = useMemo<readonly BotGroupThreadSummary[]>(() => {
    if (!serverIndexEnabled) return threads;
    if (serverState.items.length > 0 || serverState.status === 'ready') {
      return mergeBotGroupLiveThreadOverlay(serverState.items, threads, filter, !debouncedQuery, threadReadSignature, undefined, threadMutationSignature);
    }
    if (!debouncedQuery && (serverState.status === 'loading' || (serverState.status === 'error' && threads.length > 0))) {
      return threads;
    }
    return [];
  }, [debouncedQuery, filter, serverIndexEnabled, serverState.items, serverState.status, threadMutationSignature, threadReadSignature, threads]);

  const mentionReads = useMemo(
    () => filter === 'mine' && visible ? botGroupThreadMentionReads(threadReadSignature, threads) : undefined,
    [filter, visible, threadReadSignature, threads],
  );
  const runningIds = useMemo(() => runningBotGroupThreadIds(visible ? round : undefined), [visible, round]);
  const { unread, recent } = useMemo(() => {
    if (serverIndexEnabled && debouncedQuery) {
      return filterBotGroupThreads(effectiveThreads, 'all', '');
    }
    const rows = includeRunningThreadRoots(effectiveThreads, runningIds, messages, {
      selfActorId, threadReadSignature,
    });
    return filterBotGroupThreads(rows, filter, query);
  }, [debouncedQuery, effectiveThreads, filter, messages, query, runningIds, selfActorId, serverIndexEnabled, threadReadSignature]);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const openThread = useCallback((rootId: string, focusMessageId?: string) => {
    onSelectRef.current(rootId, focusMessageId);
  }, []);
  const previewCache = useRef(new WeakMap<BotGroupThreadSummary, {
    filter: BotGroupThreadFilter;
    reads: typeof mentionReads;
    preview: ReturnType<typeof botGroupThreadPreview>;
  }>());
  const now = activeVisible ? Date.now() : null;
  const { unreadRows, recentRows } = useMemo(() => {
    const cache = previewCache.current;
    const build = (list: readonly BotGroupThreadSummary[]): ThreadRowData[] => list.map(thread => {
      let entry = cache.get(thread);
      if (!entry || entry.filter !== filter || entry.reads !== mentionReads) {
        entry = { filter, reads: mentionReads, preview: botGroupThreadPreview(thread, filter, mentionReads) };
        cache.set(thread, entry);
      }
      return {
        thread,
        preview: entry.preview,
        running: runningIds.has(thread.rootId),
        timeText: isBotGroupThreadActionable(thread) ? '' : formatCompactTime(botGroupThreadActivityAt(thread), t),
      };
    });
    return { unreadRows: build(unread), recentRows: build(recent) };
  }, [filter, mentionReads, now, recent, runningIds, t, unread]);
  const totalShown = unread.length + recent.length;
  const effectiveSyncing = serverIndexEnabled
    ? serverState.status === 'loading' || query.trim() !== debouncedQuery
    : syncing;
  const emptyKey = query.trim()
    ? 'indexEmptySearch'
    : filter === 'mine'
      ? 'indexEmptyMine'
      : 'indexEmptyAll';

  return (
    <CompanionSheet
      visible={visible}
      title={t(key('indexTitle'))}
      initialSnap="full"
      onClose={onClose}
      onClosed={onClosed}
      testID="botGroup.threadIndex.sheet"
    >
      <View style={styles.content}>
        <FileBrowserSegmentedControl
          accessibilityLabel={t(key('filterAria'))}
          options={options}
          value={filter}
          onChange={onFilterChange}
          testID="botGroup.threadIndex.filter"
        />

        <View style={styles.searchBox}>
          <Search size={iconSize.sm} color={colors.textTertiary} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t(key('searchPlaceholder'))}
            placeholderTextColor={colors.textPlaceholder}
            accessibilityLabel={t(key('searchPlaceholder'))}
            returnKeyType="search"
            testID="botGroup.threadIndex.search"
            style={styles.searchInput}
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(key('clearSearch'))}
              onPress={() => setQuery('')}
              hitSlop={8}
              style={styles.clearButton}
            >
              <X size={iconSize.xs} color={colors.textTertiary} />
            </Pressable>
          ) : null}
        </View>

        {totalShown === 0 && effectiveSyncing ? (
          <View style={styles.empty} testID="botGroup.threadIndex.syncing">
            <ActivityIndicator size="small" color={colors.textTertiary} />
            <Text style={styles.emptyText}>{t(key('syncingHistory'))}</Text>
          </View>
        ) : totalShown === 0 && serverIndexEnabled && serverState.status === 'error' ? (
          <View style={styles.empty} testID="botGroup.threadIndex.error">
            <MessagesSquare size={iconSize.xl} color={colors.textTertiary} />
            <MainWindowActionButton
              density="compact"
              action={{
                label: t(key('loadFailed')),
                onPress: () => setReloadNonce(n => n + 1),
                testID: 'botGroup.threadIndex.retry',
              }}
            />
          </View>
        ) : totalShown === 0 ? (
          <View style={styles.empty}>
            <MessagesSquare size={iconSize.xl} color={colors.textTertiary} />
            <Text style={styles.emptyText}>{t(key(emptyKey))}</Text>
            {!query.trim() && filter !== 'all' && (serverIndexEnabled || threads.length > 0) ? (
              <MainWindowActionButton
                density="compact"
                action={{
                  label: t(key('viewAllThreads')),
                  onPress: () => onFilterChange('all'),
                  testID: 'botGroup.threadIndex.viewAll',
                }}
              />
            ) : null}
          </View>
        ) : (
          <View style={styles.list}>
            {unread.length > 0 ? (
              <>
                <Text style={styles.sectionTitle}>{t(key('listNews'))}</Text>
                {unreadRows.map(row => (
                  <ThreadRow
                    key={row.thread.rootId}
                    thread={row.thread}
                    identityFor={identityFor}
                    preview={row.preview}
                    running={row.running}
                    timeText={row.timeText}
                    onOpen={openThread}
                  />
                ))}
              </>
            ) : null}
            {recent.length > 0 ? (
              <>
                {unread.length > 0 ? <Text style={[styles.sectionTitle, styles.sectionTitleSpaced]}>{t(key('listRecent'))}</Text> : null}
                {recentRows.map(row => (
                  <ThreadRow
                    key={row.thread.rootId}
                    thread={row.thread}
                    identityFor={identityFor}
                    preview={row.preview}
                    running={row.running}
                    timeText={row.timeText}
                    onOpen={openThread}
                  />
                ))}
              </>
            ) : null}
            {serverIndexEnabled && serverState.loadMoreError ? (
              <View style={styles.syncingFooter}>
                <MainWindowActionButton
                  density="compact"
                  action={{
                    label: t(key('loadFailed')),
                    onPress: handleLoadMore,
                    testID: 'botGroup.threadIndex.loadMoreRetry',
                  }}
                />
              </View>
            ) : serverIndexEnabled && serverState.loadingMore ? (
              <View style={styles.syncingFooter} testID="botGroup.threadIndex.loadingMore">
                <ActivityIndicator size="small" color={colors.textTertiary} />
                <Text style={styles.metaText}>{t(key('loadingMore'))}</Text>
              </View>
            ) : serverIndexEnabled && serverState.hasMore && serverState.nextBefore ? (
              <View style={styles.syncingFooter}>
                <MainWindowActionButton
                  density="compact"
                  action={{
                    label: t(key('loadMore')),
                    onPress: handleLoadMore,
                    disabled: serverState.refreshing,
                    testID: 'botGroup.threadIndex.loadMore',
                  }}
                />
              </View>
            ) : serverIndexEnabled && serverState.status === 'error' ? (
              <View style={styles.syncingFooter}>
                <MainWindowActionButton
                  density="compact"
                  action={{
                    label: t(key('loadFailed')),
                    onPress: () => setReloadNonce(n => n + 1),
                    testID: 'botGroup.threadIndex.retry',
                  }}
                />
              </View>
            ) : effectiveSyncing ? (
              <View style={styles.syncingFooter} testID="botGroup.threadIndex.syncing">
                <ActivityIndicator size="small" color={colors.textTertiary} />
                <Text style={styles.metaText}>{t(key('syncingHistory'))}</Text>
              </View>
            ) : null}
          </View>
        )}
      </View>
    </CompanionSheet>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: spacing.md },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    color: colors.textPrimary,
    paddingVertical: spacing.xs,
  },
  clearButton: { padding: spacing.xs },
  list: { gap: spacing.xs },
  sectionTitle: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: colors.textSecondary,
    paddingHorizontal: spacing.xs,
    paddingTop: spacing.xs,
  },
  sectionTitleSpaced: { paddingTop: spacing.md },
  row: {
    borderRadius: radius.control,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  rowBody: {
    borderRadius: radius.control,
    gap: spacing.xs,
  },
  rowPressed: { backgroundColor: colors.surfaceChip },
  metaMain: { flex: 1, minWidth: 0 },
  snippet: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    color: colors.textSecondary,
  },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  rootText: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.regular,
    color: colors.textPrimary,
  },
  rootTextUnread: { fontWeight: fontWeight.medium },
  timeText: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    color: colors.textTertiary,
    flexShrink: 0,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingLeft: iconSize.lg + spacing.sm,
  },
  metaText: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    color: colors.textTertiary,
  },
  trailingMeta: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  codeRef: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    borderRadius: radius.micro,
    paddingHorizontal: spacing.xs,
    paddingVertical: 1,
  },
  codeRefPressed: {
    backgroundColor: colors.surfaceChip,
  },
  codeRefText: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontVariant: ['tabular-nums'],
    color: colors.textTertiary,
  },
  unreadWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  unreadDot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.botUnread,
  },
  unreadText: {
    fontVariant: ['tabular-nums'],
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xl * 2,
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  emptyText: {
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  syncingFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.md,
  },
});
