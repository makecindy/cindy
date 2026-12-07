import { clearBotGroupDetails, forgetBotGroupDetail, patchBotGroupDetailRead, preloadBotGroupDetail } from './botGroupDetailCache';
import { isBotGroupThreadActionable } from '@cindy/maker-shared/botGroupPresentation';
/**
 * 伙伴群聊列表的 renderer 镜像，以及分工（安排）操作的调用入口。
 *
 * 权威数据在 main（当前账号本地库的 bot_groups / members / messages），这里只缓存
 * `listBotGroups()` 的最新一份摘要，供统一侧栏与群设置抽屉读取。main 每次
 * 变更都会推 `onBotGroupChanged`，收到后整表重取（IPC 没有单群摘要读取）：推送先攒
 * 300ms 再读一次，一段对话里连发的推送只读一两次；同一时刻只有一个请求在飞，期间再来的
 * 合并成一次补取；读回的摘要与当前一致时不通知订阅者，侧栏与角标不重绘。账号（data
 * owner）切换时立即清空，旧账号的迟到响应一律丢弃（electron-security-and-process-boundaries
 * §4–5：renderer 不持有真相）。
 */
import { useCallback, useSyncExternalStore } from 'react';
import { seedBotGroupReadState } from './botReadState';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { discardDraftTree } from '@/lib/composerDraftStore';
import { botGroupAttachmentScope } from './botGroupAttachments';
import {
  isNonRetryableChatAuthErrorCode,
  isRecoverableOnAuthStateChange,
  isSameOwnerAuthenticatedState,
  nonRetryableChatAuthErrorCode,
} from './chatError';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import type {
  BotGroupDetail,
  BotGroupMutationResult,
  BotGroupPlanAction,
  BotGroupPlanActionInput,
  BotGroupPlanEditInput,
  BotGroupSummary,
} from '../../../shared/botGroupChat';

export interface BotGroupListSnapshot {
  groups: readonly BotGroupSummary[];
  /** True once the first list request for the current owner settled. */
  loaded: boolean;
}

type MakerApi = Window['electronAPI']['maker'];

const EMPTY_SNAPSHOT: BotGroupListSnapshot = { groups: [], loaded: false };

let snapshot: BotGroupListSnapshot = EMPTY_SNAPSHOT;
let owner = getDataOwnerGeneration();
let generation = 0;
const personalList = new Map<string, { hidden: boolean; revision: number }>();
const visibleGroups = (groups: readonly BotGroupSummary[]) => groups.filter(group => !personalList.get(group.id)?.hidden);
let inFlight: Promise<void> | null = null;
let pendingRefresh: 'none' | 'passive' | 'explicit' = 'none';
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDeadline = 0;
let readFailures = 0;
let retryHaltedAuthCode: string | null = null;
let authRecoveryEpoch = 0;
let syncUsers = 0;
let hydratedOwner = '';
let restorePromise: Promise<readonly BotGroupSummary[]> | null = null;
let restoredGroups: readonly BotGroupSummary[] = [];
let listReadVersion = 0;
/** Pushes within this window collapse into one list read. */
const PUSH_REFRESH_DELAY_MS = 300;
let unsubscribePush: (() => void) | null = null;
let unsubscribeAuth: (() => void) | null = null;
const listeners = new Set<() => void>();
const removalListeners = new Set<(groupId: string) => void>();
const optimisticThreadReadListeners = new Set<(groupId: string, rootId: string) => void>();
interface OptimisticGroupReadGuard {
  serverUnread: { count: number; mentioned: boolean };
  previousUnread: { count: number; mentioned: boolean };
  lastMessageId: string | null;
  appliedEpoch: number;
  pending: boolean;
}
let optimisticReadEpoch = 0;
const optimisticReadGuards = new Map<string, OptimisticGroupReadGuard>();

/**
 * The group IPC surface, or null while the preload in this window has not
 * bridged it (secondary windows, older hosts, tests).
 */
export function botGroupApi(): MakerApi | null {
  if (typeof window === 'undefined') return null;
  const maker = window.electronAPI?.maker;
  return maker && typeof maker.listBotGroups === 'function' ? maker : null;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function ensureOwner(): void {
  if (isDataOwnerGenerationCurrent(owner)) return;
  owner = getDataOwnerGeneration();
  generation += 1;
  inFlight = null;
  pendingRefresh = 'none';
  cancelPushRefresh();
  cancelRetryRefresh();
  retryDeadline = 0;
  readFailures = 0;
  retryHaltedAuthCode = null;
  authRecoveryEpoch = 0;
  restorePromise = null;
  restoredGroups = [];
  snapshot = EMPTY_SNAPSHOT;
  personalList.clear();
  optimisticReadGuards.clear();
  optimisticReadEpoch += 1;
}

function cancelPushRefresh(): void {
  if (pushTimer !== null) clearTimeout(pushTimer);
  pushTimer = null;
}

function cancelRetryRefresh(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

function isInRetryCooldown(): boolean {
  return retryTimer !== null && Date.now() < retryDeadline;
}

/** A failed final push must recover even when the room has no more activity. */
function scheduleRetryRefresh(retryAt?: number): void {
  if (syncUsers === 0 || retryTimer !== null) return;
  const requestOwner = owner;
  const requestGeneration = generation;
  const backoff = Math.min(30000, 1000 * 2 ** Math.min(readFailures++, 5));
  const now = Date.now();
  if (typeof retryAt === 'number' && Number.isFinite(retryAt) && retryAt > now) {
    retryDeadline = Math.max(retryDeadline, Math.min(now + 300_000, retryAt));
    // Cancel any passive push timer queued before the rate-limit response arrived so it
    // cannot cancel this retry timer and emit another IPC call during cooldown.
    cancelPushRefresh();
  }
  const serverDelay = Math.max(0, retryDeadline - now);
  const delay = Math.max(backoff, serverDelay);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (syncUsers === 0 || requestGeneration !== generation || !isDataOwnerGenerationCurrent(requestOwner)) return;
    runRefreshBotGroups('explicit');
  }, delay);
}

/** A push changed something: read the list once the burst has settled. */
function schedulePushRefresh(): void {
  if (pushTimer !== null) return;
  // During an explicit server rate-limit cooldown, keep the scheduled retry deadline
  // instead of firing redundant IPC calls on every push burst.
  if (isInRetryCooldown()) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    if (isInRetryCooldown()) return;
    runRefreshBotGroups('passive');
  }, PUSH_REFRESH_DELAY_MS);
}

function applySnapshot(next: BotGroupListSnapshot): void {
  snapshot = next;
  emit();
}

function summaryFromDetail(detail: BotGroupDetail): BotGroupSummary {
  const {
    metadataRetryAt: _metadataRetryAt,
    historyRevision: _historyRevision,
    messageUpdates: _messageUpdates,
    reactionRevision: _reactionRevision,
    reactionRevisions: _reactionRevisions,
    messages: _messages,
    executionFailures: _executionFailures,
    threadShareUpdates: _threadShareUpdates,
    threadShareVersion: _threadShareVersion,
    hasMoreBefore: _hasMoreBefore,
    forwardCursor: _forwardCursor,
    pageOldestSequence: _pageOldestSequence,
    pageNewestSequence: _pageNewestSequence,
    round: _round,
    plans: _plans,
    threads: _threads,
    readSequence: _readSequence,
    threadsSyncing: _threadsSyncing,
    threadsReady: _threadsReady,
    ...summary
  } = detail;
  return summary;
}

/**
 * Hydrate an archived/dissolved group's list summary from a freshly loaded `getBotGroup()`
 * detail so `BotGroupSettingsDrawer` has authoritative members/roles (unarchive, leave,
 * members tab) even after cold start when `listGroups()` skips per-room snapshot reads.
 */
export function syncBotGroupSummaryFromDetail(detail: BotGroupDetail): void {
  ensureOwner();
  if (detail.conversationKind === 'direct') return;
  const index = snapshot.groups.findIndex(group => group.id === detail.id);
  if (index < 0) return;
  const current = snapshot.groups[index]!;
  if (!detail.archived && !detail.dissolvedAt && !(current.members.length === 0 && detail.members.length > 0)) return;
  const nextSummary = summaryFromDetail(detail);
  if (JSON.stringify(current) === JSON.stringify(nextSummary)) return;
  const groups = snapshot.groups.slice();
  groups[index] = nextSummary;
  applySnapshot({ ...snapshot, groups });
  persistList();
}

function persistList(): void {
  if (!owner.dataOwnerId || isSecondaryWindow()) return;
  void botGroupApi()?.chatDisplayCache?.({ action: 'write', key: 'groups', owner, value: snapshot.groups }).catch(() => undefined);
}

function restoreList(): Promise<readonly BotGroupSummary[]> | null {
  const key = JSON.stringify(owner);
  if (!owner.dataOwnerId) return null;
  if (hydratedOwner === key) return restorePromise;
  hydratedOwner = key;
  const requestOwner = owner;
  const version = listReadVersion;
  const read = botGroupApi()?.chatDisplayCache?.({ action: 'read', key: 'groups', owner });
  if (!read) {
    restorePromise = null;
    return null;
  }
  const pending = read.then(value => {
    if (!isDataOwnerGenerationCurrent(requestOwner) || !Array.isArray(value)) return [] as readonly BotGroupSummary[];
    if (!value.every(row => row && typeof row.id === 'string' && typeof row.name === 'string' && Array.isArray(row.members))) {
      return [] as readonly BotGroupSummary[];
    }
    const groups = visibleGroups(value as BotGroupSummary[]);
    restoredGroups = groups;
    if (listReadVersion === version) applySnapshot({ groups, loaded: false });
    return groups;
  }).catch(() => [] as readonly BotGroupSummary[]);
  restorePromise = pending;
  return pending;
}

/**
 * Archived and dissolved rooms skip per-room snapshot reads during list refresh, so cold-start
 * list results may arrive with `members: []`. Preserve persisted member projections from the
 * previous/restored list so member-name search (TeammateSearchResults) still finds them.
 */
function mergePersistedInactiveMembers(
  incoming: readonly BotGroupSummary[],
  cached: readonly BotGroupSummary[],
): BotGroupSummary[] {
  if (cached.length === 0) return incoming as BotGroupSummary[];
  const byId = new Map<string, BotGroupSummary>();
  for (const group of cached) {
    if (group.members.length > 0) byId.set(group.id, group);
  }
  if (byId.size === 0) return incoming as BotGroupSummary[];
  return incoming.map(group => {
    if ((!group.archived && !group.dissolvedAt) || group.members.length > 0) return group;
    const previous = byId.get(group.id);
    if (!previous) return group;
    return {
      ...group,
      members: previous.members,
      organizerBotId: group.organizerBotId ?? previous.organizerBotId,
      lastMessage: group.lastMessage ?? previous.lastMessage,
      lastReplyAt: group.lastReplyAt || previous.lastReplyAt,
    };
  });
}

function runRefreshBotGroups(mode: 'passive' | 'explicit'): void {
  ensureOwner();
  const api = botGroupApi();
  if (!api) return;
  if (mode === 'passive' && isInRetryCooldown()) return;
  const restore = restoreList();
  if (inFlight) {
    if (mode === 'explicit' || pendingRefresh === 'none') pendingRefresh = mode;
    return;
  }
  cancelRetryRefresh();
  const requestOwner = owner;
  const requestGeneration = generation;
  const requestAuthRecovery = authRecoveryEpoch;
  const requestOptimisticEpoch = optimisticReadEpoch;
  const isCurrent = () =>
    requestGeneration === generation && isDataOwnerGenerationCurrent(requestOwner);
  const handleReadFailure = (nonRetryableAuthCode: string | undefined, retryAt?: number) => {
    if (nonRetryableAuthCode) {
      cancelRetryRefresh();
      retryDeadline = 0;
      readFailures = 0;
      if (syncUsers > 0 && isRecoverableOnAuthStateChange(nonRetryableAuthCode) && authRecoveryEpoch !== requestAuthRecovery) {
        // Cloud auth recovered while this request was in flight; schedule one immediate follow-up read.
        retryHaltedAuthCode = null;
        pendingRefresh = 'explicit';
      } else {
        retryHaltedAuthCode = nonRetryableAuthCode;
      }
      return;
    }
    retryHaltedAuthCode = null;
    scheduleRetryRefresh(retryAt);
  };
  const request = (async () => {
    try {
      // Every change kind re-reads the list, including 'plan' (open-plan status in the row).
      const result = await api.listBotGroups();
      if (!isCurrent()) return;
      if (result.ok) { readFailures = 0; retryDeadline = 0; retryHaltedAuthCode = null; listReadVersion++; }
      else handleReadFailure(isNonRetryableChatAuthErrorCode(result.errorCode) ? result.errorCode : undefined, result.retryAt);
      let nextGroups = result.ok ? visibleGroups(result.groups) : [];
      if (result.ok) {
        const needsPersistedMembers = nextGroups.some(group => (group.archived || group.dissolvedAt) && group.members.length === 0);
        if (needsPersistedMembers && restore) await restore;
        if (!isCurrent()) return;
        nextGroups = mergePersistedInactiveMembers(
          nextGroups,
          snapshot.groups.length > 0 ? [...restoredGroups, ...snapshot.groups] : restoredGroups,
        );
        // Protect in-flight list reads that started before a synchronous optimistic local read.
        if (optimisticReadGuards.size > 0) {
          let needsFollowUp = false;
          nextGroups = nextGroups.map(group => {
            const guard = optimisticReadGuards.get(group.id);
            if (!guard) return group;
            const newerMessage = group.lastMessage?.messageId !== undefined
              && group.lastMessage.messageId !== guard.lastMessageId;
            if (newerMessage) {
              optimisticReadGuards.delete(group.id);
              return group;
            }
            if (guard.pending || requestOptimisticEpoch < guard.appliedEpoch) {
              needsFollowUp = true;
              const staleUnread = group.serverUnread && (
                group.serverUnread.count > guard.serverUnread.count
                || (group.serverUnread.count === guard.serverUnread.count && group.serverUnread.mentioned && !guard.serverUnread.mentioned)
              );
              if (staleUnread) {
                return { ...group, serverUnread: guard.serverUnread };
              }
              return group;
            }
            // A list read started after the optimistic read has settled; main's optimistic overlay is now authoritative.
            optimisticReadGuards.delete(group.id);
            return group;
          });
          if (needsFollowUp && pendingRefresh === 'none') pendingRefresh = 'explicit';
        }
        seedBotGroupReadState(nextGroups);
      }
      if (result.ok && snapshot.loaded) {
        const listed = new Map(nextGroups.map(group => [group.id, group]));
        let newestUnread: BotGroupSummary | undefined;
        for (const previous of snapshot.groups) {
          const group = listed.get(previous.id);
          if (!group) forgetBotGroupDetail(previous.id);
          else if (group.serverBacked && group.serverUnread?.count && group.lastMessage?.messageId
            && group.lastMessage.messageId !== previous.lastMessage?.messageId
            && group.lastMessage.createdAt > (newestUnread?.lastMessage?.createdAt ?? -Infinity)) newestUnread = group;
        }
        // Reconnect may update many summaries together. Speculate on one room per list read.
        if (newestUnread) void preloadBotGroupDetail(newestUnread.id, newestUnread.conversationKind === 'direct');
      }
      // An unchanged list keeps its snapshot: subscribers (sidebar, Dock badge) do not re-render.
      if (result.ok && snapshot.loaded && JSON.stringify(nextGroups) === JSON.stringify(snapshot.groups)) return;
      // 失败时保留上一份列表：侧栏不因一次读失败把所有群清空。
      if (!result.ok && snapshot.loaded) return;
      applySnapshot(result.ok ? { groups: nextGroups, loaded: true } : { ...snapshot, loaded: true });
      if (result.ok) persistList();
    } catch (error) {
      if (isCurrent()) {
        handleReadFailure(nonRetryableChatAuthErrorCode(error));
        if (!snapshot.loaded) applySnapshot({ ...snapshot, loaded: true });
      }
    }
  })();
  inFlight = request;
  void request.finally(() => {
    if (inFlight !== request) return;
    inFlight = null;
    const next = pendingRefresh;
    pendingRefresh = 'none';
    if (next === 'explicit' || (next === 'passive' && !isInRetryCooldown())) {
      runRefreshBotGroups(next);
    }
  });
}

/** Re-read the list from main; concurrent calls collapse into one follow-up. */
export function refreshBotGroups(): void {
  runRefreshBotGroups('explicit');
}

/**
 * Keep the list in sync with main while a Bots surface is mounted. Returns the
 * release callback; the push subscription is shared by all users.
 */
export function startBotGroupSync(): () => void {
  syncUsers += 1;
  if (syncUsers === 1) {
    const api = botGroupApi();
    if (api && typeof api.onBotGroupChanged === 'function') {
      unsubscribePush = api.onBotGroupChanged((payload, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        if (payload.change === 'attachments') return;
        ensureOwner();
        if (payload.change === 'deleted') {
          discardDraftTree(botGroupAttachmentScope(payload.groupId));
          for (const listener of removalListeners) listener(payload.groupId);
        }
        if (payload.change === 'list' && payload.listState && (personalList.get(payload.groupId)?.revision ?? 0) < payload.listState.revision) {
          if (payload.listState.hidden) discardDraftTree(botGroupAttachmentScope(payload.groupId));
          personalList.set(payload.groupId, payload.listState);
          listReadVersion++;
          const groups = visibleGroups(snapshot.groups);
          seedBotGroupReadState(groups);
          applySnapshot({ ...snapshot, groups });
          persistList();
        }
        schedulePushRefresh();
      });
    }
    if (typeof window !== 'undefined' && typeof window.electronAPI?.onAuthStateChange === 'function') {
      unsubscribeAuth = window.electronAPI.onAuthStateChange((state) => {
        ensureOwner();
        if (!isSameOwnerAuthenticatedState(state, owner)) return;
        if (isRecoverableOnAuthStateChange(retryHaltedAuthCode)) {
          retryHaltedAuthCode = null;
          authRecoveryEpoch += 1;
          refreshBotGroups();
        } else if (inFlight) {
          authRecoveryEpoch += 1;
        }
      });
    }
  }
  refreshBotGroups();
  return () => {
    syncUsers = Math.max(0, syncUsers - 1);
    if (syncUsers === 0) {
      unsubscribePush?.();
      unsubscribePush = null;
      unsubscribeAuth?.();
      unsubscribeAuth = null;
      cancelPushRefresh();
      cancelRetryRefresh();
      readFailures = 0;
      retryHaltedAuthCode = null;
      authRecoveryEpoch = 0;
    }
  };
}

export function getBotGroupListSnapshot(): BotGroupListSnapshot {
  ensureOwner();
  return snapshot;
}

export function subscribeBotGroups(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeBotGroupRemoval(listener: (groupId: string) => void): () => void {
  removalListeners.add(listener);
  return () => removalListeners.delete(listener);
}

export function subscribeOptimisticBotGroupThreadRead(
  listener: (groupId: string, rootId: string) => void,
): () => void {
  optimisticThreadReadListeners.add(listener);
  return () => optimisticThreadReadListeners.delete(listener);
}

function commitOptimisticGroupUnread(
  groupId: string,
  serverUnread: { count: number; mentioned: boolean },
  detailPatch: { readSeq?: string; clearedThreadRootId?: string },
  pending = false,
): (ok: boolean) => void {
  ensureOwner();
  const capturedOwner = owner;
  const revertDetail = patchBotGroupDetailRead(groupId, { ...detailPatch, serverUnread });
  const settleDetail = (ok: boolean) => { if (!ok) revertDetail(); };
  const index = snapshot.groups.findIndex(group => group.id === groupId);
  if (index < 0) return settleDetail;
  const current = snapshot.groups[index]!;
  if (!current.serverUnread) return settleDetail;
  const previousUnread = current.serverUnread;
  optimisticReadEpoch += 1;
  const guard: OptimisticGroupReadGuard = {
    serverUnread,
    previousUnread,
    lastMessageId: current.lastMessage?.messageId ?? null,
    appliedEpoch: optimisticReadEpoch,
    pending,
  };
  optimisticReadGuards.set(groupId, guard);
  if (
    current.serverUnread.count !== serverUnread.count
    || current.serverUnread.mentioned !== serverUnread.mentioned
  ) {
    const groups = snapshot.groups.slice();
    groups[index] = { ...current, serverUnread };
    applySnapshot({ ...snapshot, groups });
    persistList();
  }
  return (ok: boolean) => {
    settleDetail(ok);
    if (!isDataOwnerGenerationCurrent(capturedOwner) || optimisticReadGuards.get(groupId) !== guard) return;
    if (ok) {
      guard.pending = false;
      guard.appliedEpoch = ++optimisticReadEpoch;
      return;
    }
    optimisticReadGuards.delete(groupId);
    const idx = snapshot.groups.findIndex(group => group.id === groupId);
    if (idx >= 0) {
      const live = snapshot.groups[idx]!;
      if (
        live.serverUnread
        && live.serverUnread.count === serverUnread.count
        && live.serverUnread.mentioned === serverUnread.mentioned
        && (live.lastMessage?.messageId ?? null) === guard.lastMessageId
      ) {
        const groups = snapshot.groups.slice();
        groups[idx] = { ...live, serverUnread: previousUnread };
        applySnapshot({ ...snapshot, groups });
        persistList();
      }
    }
    void refreshBotGroups();
  };
}

/**
 * Synchronously clear main-timeline unread state for a server-backed group on Desktop
 * before the `POST /read` network call returns, preserving any remaining unread threads.
 * Returns a settle callback to mark the `manage('read')` IPC complete or revert on failure.
 */
export function applyOptimisticBotGroupMainRead(
  groupId: string,
  detail: Pick<BotGroupDetail, 'serverUnread' | 'threads' | 'conversationKind'>,
  readSeq: string,
): (ok: boolean) => void {
  if (!groupId) return () => {};
  // Cold `cacheOnly` group pages can omit `threads`; avoid zeroing unknown unread thread counts.
  if (detail.threads === undefined && detail.conversationKind !== 'direct') {
    patchBotGroupDetailRead(groupId, { readSeq });
    return () => {};
  }
  let threadCount = 0;
  let threadMentioned = false;
  for (const thread of detail.threads ?? []) {
    if (!isBotGroupThreadActionable(thread)) continue;
    threadCount += thread.unread.count;
    if (thread.unread.mentioned) threadMentioned = true;
  }
  const nextUnread = { count: Math.min(99, threadCount), mentioned: threadMentioned };
  return commitOptimisticGroupUnread(groupId, nextUnread, { readSeq }, true);
}

/**
 * Synchronously clear one thread's unread badge in the sidebar, detail cache, and open
 * group view before the `POST /read` network call returns.
 */
export function applyOptimisticBotGroupThreadRead(
  groupId: string,
  rootId: string,
  group: Pick<BotGroupDetail, 'serverUnread' | 'threads'>,
): void {
  if (!groupId || !rootId) return;
  ensureOwner();
  const target = group.threads?.find(thread => thread.rootId === rootId);
  const dropped = target && isBotGroupThreadActionable(target) ? target.unread.count : 0;
  const currentSummary = snapshot.groups.find(item => item.id === groupId);
  const baseUnread = currentSummary?.serverUnread ?? group.serverUnread;
  if (baseUnread && dropped > 0) {
    const nextCount = Math.max(0, baseUnread.count - dropped);
    let otherThreadCount = 0;
    let otherThreadMentioned = false;
    for (const thread of group.threads ?? []) {
      if (thread.rootId === rootId || !isBotGroupThreadActionable(thread)) continue;
      otherThreadCount += thread.unread.count;
      if (thread.unread.mentioned) otherThreadMentioned = true;
    }
    // If main still has unread messages (nextCount > otherThreadCount), preserve mentioned until server confirms.
    const nextMentioned = nextCount === 0
      ? false
      : nextCount <= otherThreadCount
        ? otherThreadMentioned
        : baseUnread.mentioned;
    commitOptimisticGroupUnread(groupId, { count: nextCount, mentioned: nextMentioned }, { clearedThreadRootId: rootId });
  } else {
    patchBotGroupDetailRead(groupId, { clearedThreadRootId: rootId });
  }
  for (const listener of [...optimisticThreadReadListeners]) listener(groupId, rootId);
}

export function useBotGroupList(): BotGroupListSnapshot {
  return useSyncExternalStore(subscribeBotGroups, getBotGroupListSnapshot, getBotGroupListSnapshot);
}

/** One listed group, or null; a null id reads nothing and never re-renders on list refreshes. */
export function useBotGroupSummary(groupId: string | null): BotGroupSummary | null {
  const read = useCallback(
    () => (groupId ? getBotGroupListSnapshot().groups.find((group) => group.id === groupId) ?? null : null),
    [groupId],
  );
  return useSyncExternalStore(subscribeBotGroups, read, read);
}

const NOT_READY: BotGroupMutationResult = { ok: false, errorCode: 'HOST_NOT_READY', message: '' };

/**
 * Run a 分工 action (开始 / 不用了 / 继续 / 重试) on a plan. Main pushes a `'plan'`
 * change afterwards, which every mounted surface re-reads; the list is refreshed here
 * as well so the sidebar follows at once. Resolves null when the data owner changed
 * while the call was in flight — the answer belongs to another account.
 */
export async function runBotGroupPlanAction(
  action: BotGroupPlanAction,
  input: BotGroupPlanActionInput,
): Promise<BotGroupMutationResult | null> {
  const api = botGroupApi();
  const call =
    action === 'start'
      ? api?.startBotGroupPlan
      : action === 'dismiss'
        ? api?.dismissBotGroupPlan
        : action === 'continue'
          ? api?.continueBotGroupPlan
          : api?.retryBotGroupPlan;
  if (!api || typeof call !== 'function') return NOT_READY;
  return settlePlanMutation(() => call(input));
}

/** Reassign or remove a step of a proposed plan. */
export async function editBotGroupPlanStep(input: BotGroupPlanEditInput): Promise<BotGroupMutationResult | null> {
  const api = botGroupApi();
  if (!api || typeof api.editBotGroupPlanStep !== 'function') return NOT_READY;
  return settlePlanMutation(() => api.editBotGroupPlanStep(input));
}

/** Whether 分工 you start here go on by themselves; kept on this computer (§7.4). */
export async function setBotGroupAutoContinue(groupId: string, autoContinue: boolean): Promise<BotGroupMutationResult | null> {
  const api = botGroupApi();
  if (!api || typeof api.updateBotGroup !== 'function') return NOT_READY;
  return settlePlanMutation(() => api.updateBotGroup({ groupId, autoContinue }));
}

async function settlePlanMutation(
  run: () => Promise<BotGroupMutationResult>,
): Promise<BotGroupMutationResult | null> {
  const requestOwner = getDataOwnerGeneration();
  const result = await run();
  if (!isDataOwnerGenerationCurrent(requestOwner)) return null;
  if (result.ok) refreshBotGroups();
  return result;
}

/** Test-only reset of the module state. */
export function resetBotGroupStoreForTests(): void {
  clearBotGroupDetails();
  hydratedOwner = ''; listReadVersion++;
  unsubscribePush?.();
  unsubscribePush = null;
  unsubscribeAuth?.();
  unsubscribeAuth = null;
  syncUsers = 0;
  generation += 1;
  inFlight = null;
  pendingRefresh = 'none';
  cancelPushRefresh();
  cancelRetryRefresh();
  retryDeadline = 0;
  readFailures = 0;
  retryHaltedAuthCode = null;
  authRecoveryEpoch = 0;
  restorePromise = null;
  restoredGroups = [];
  owner = getDataOwnerGeneration();
  snapshot = EMPTY_SNAPSHOT;
  personalList.clear();
  optimisticReadGuards.clear();
  optimisticReadEpoch = 0;
  listeners.clear();
  removalListeners.clear();
  optimisticThreadReadListeners.clear();
}
