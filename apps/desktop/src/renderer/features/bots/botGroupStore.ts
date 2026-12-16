import { newerGroupSummary, withBotGroupMembership } from './botGroupRouteDetail';
import { clearBotGroupDetails, forgetBotGroupDetail, patchBotGroupDetailRead, preloadBotGroupDetail } from './botGroupDetailCache';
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
  loaded: boolean;
}

type MakerApi = Window['electronAPI']['maker'];

const EMPTY_SNAPSHOT: BotGroupListSnapshot = { groups: [], loaded: false };

let snapshot: BotGroupListSnapshot = EMPTY_SNAPSHOT;
let hasLiveList = false;
let owner = getDataOwnerGeneration();
let generation = 0;
const personalList = new Map<string, { hidden: boolean; revision: number }>();
const visibleGroups = (groups: readonly BotGroupSummary[]) => groups.filter(group => !personalList.get(group.id)?.hidden);
let inFlight: Promise<void> | null = null;
let detailsDuringListRead: Map<string, BotGroupSummary> | null = null;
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
const PUSH_REFRESH_DELAY_MS = 300;
let unsubscribePush: (() => void) | null = null;
let unsubscribeAuth: (() => void) | null = null;
const listeners = new Set<() => void>();
const removalListeners = new Set<(groupId: string) => void>();
const optimisticThreadReadListeners = new Set<(groupId: string, rootId: string) => void>();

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
  detailsDuringListRead = null;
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
  hasLiveList = false;
  personalList.clear();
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

function scheduleRetryRefresh(retryAt?: number): void {
  if (syncUsers === 0 || retryTimer !== null) return;
  const requestOwner = owner;
  const requestGeneration = generation;
  const backoff = Math.min(30000, 1000 * 2 ** Math.min(readFailures++, 5));
  const now = Date.now();
  if (typeof retryAt === 'number' && Number.isFinite(retryAt) && retryAt > now) {
    retryDeadline = Math.max(retryDeadline, Math.min(now + 300_000, retryAt));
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

function schedulePushRefresh(): void {
  if (pushTimer !== null) return;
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

export function syncBotGroupSummaryFromDetail(detail: BotGroupDetail, source: 'live' | 'cache' = 'live'): void {
  ensureOwner();
  if (detail.conversationKind === 'direct') return;
  const nextSummary = summaryFromDetail(detail);
  if (source === 'live' && detail.serverBacked) detailsDuringListRead?.set(detail.id, nextSummary);
  const index = snapshot.groups.findIndex(group => group.id === detail.id);
  if (index < 0) return;
  const current = snapshot.groups[index]!;
  if (newerGroupSummary(current, detail) || Boolean(current.archived) !== Boolean(detail.archived)) return;
  if (!detail.archived && !detail.dissolvedAt && !(current.members.length === 0 && detail.members.length > 0)) return;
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
  const isCurrent = () =>
    requestGeneration === generation && isDataOwnerGenerationCurrent(requestOwner);
  const handleReadFailure = (nonRetryableAuthCode: string | undefined, retryAt?: number) => {
    hasLiveList = false;
    if (nonRetryableAuthCode) {
      cancelRetryRefresh();
      retryDeadline = 0;
      readFailures = 0;
      if (syncUsers > 0 && isRecoverableOnAuthStateChange(nonRetryableAuthCode) && authRecoveryEpoch !== requestAuthRecovery) {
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
  const concurrentDetails = new Map<string, BotGroupSummary>();
  detailsDuringListRead = concurrentDetails;
  const request = (async () => {
    try {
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
        if (concurrentDetails.size) nextGroups = nextGroups.map(group => {
          const detail = concurrentDetails.get(group.id);
          if (!detail || !group.serverBacked || group.conversationKind === 'direct' || newerGroupSummary(group, detail)) return group;
          if (!newerGroupSummary(detail, group)) return withBotGroupMembership(group, detail);
          return { ...detail, serverUnread: group.serverUnread, lastMessage: group.lastMessage, lastReplyAt: group.lastReplyAt };
        });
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
        if (newestUnread) void preloadBotGroupDetail(newestUnread.id, newestUnread.conversationKind === 'direct');
      }
      hasLiveList = result.ok;
      if (result.ok && snapshot.loaded && JSON.stringify(nextGroups) === JSON.stringify(snapshot.groups)) return;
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
    detailsDuringListRead = null;
    const next = pendingRefresh;
    pendingRefresh = 'none';
    if (next === 'explicit' || (next === 'passive' && !isInRetryCooldown())) {
      runRefreshBotGroups(next);
    }
  });
}

export function refreshBotGroups(): void {
  runRefreshBotGroups('explicit');
}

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
      hasLiveList = false;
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

export function botGroupVisibility(id: string): 'visible' | 'hidden' | 'unknown' {
  ensureOwner();
  if (personalList.get(id)?.hidden) return 'hidden';
  return hasLiveList && snapshot.groups.some(group => group.id === id && group.serverBacked) ? 'visible' : 'unknown';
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

export function applyOptimisticBotGroupMainRead(
  groupId: string,
  readSeq: string,
): (ok: boolean) => void {
  if (!groupId) return () => {};
  const revert = patchBotGroupDetailRead(groupId, { readSeq });
  return ok => { if (!ok) revert(); };
}

export function applyOptimisticBotGroupThreadRead(
  groupId: string,
  rootId: string,
): void {
  if (!groupId || !rootId) return;
  patchBotGroupDetailRead(groupId, { clearedThreadRootId: rootId });
  for (const listener of [...optimisticThreadReadListeners]) listener(groupId, rootId);
}

export function useBotGroupList(): BotGroupListSnapshot {
  return useSyncExternalStore(subscribeBotGroups, getBotGroupListSnapshot, getBotGroupListSnapshot);
}

export function useBotGroupSummary(groupId: string | null): BotGroupSummary | null {
  const read = useCallback(
    () => (groupId ? getBotGroupListSnapshot().groups.find((group) => group.id === groupId) ?? null : null),
    [groupId],
  );
  return useSyncExternalStore(subscribeBotGroups, read, read);
}

const NOT_READY: BotGroupMutationResult = { ok: false, errorCode: 'HOST_NOT_READY', message: '' };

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

export async function editBotGroupPlanStep(input: BotGroupPlanEditInput): Promise<BotGroupMutationResult | null> {
  const api = botGroupApi();
  if (!api || typeof api.editBotGroupPlanStep !== 'function') return NOT_READY;
  return settlePlanMutation(() => api.editBotGroupPlanStep(input));
}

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

export function resetBotGroupStoreForTests(): void {
  hasLiveList = false;
  clearBotGroupDetails();
  hydratedOwner = ''; listReadVersion++;
  unsubscribePush?.();
  unsubscribePush = null;
  unsubscribeAuth?.();
  unsubscribeAuth = null;
  syncUsers = 0;
  generation += 1;
  inFlight = null;
  detailsDuringListRead = null;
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
  listeners.clear();
  removalListeners.clear();
  optimisticThreadReadListeners.clear();
}
