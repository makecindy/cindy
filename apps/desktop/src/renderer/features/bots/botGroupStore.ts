/**
 * 伙伴群聊列表的 renderer 镜像，以及分工（安排）操作的调用入口。
 *
 * 权威数据在 main（当前账号本地库的 bot_groups / members / messages），这里只缓存
 * `listBotGroups()` 的最新一份摘要，供统一侧栏与群设置抽屉读取。main 每次
 * 变更都会推 `onBotGroupChanged`，收到后先攒 300ms 再读：一段对话里连发的推送只读
 * 一两次。行级变更（messages／round／plan／updated）只重读变化的群（`getBotGroupSummary`），
 * 单群在飞期间再来的合并成一次补取；建群／删群、触及全部行的突发或旧宿主没有单群读取时
 * 整表重取。读回的摘要与当前一致时不通知订阅者，侧栏与角标不重绘。账号（data
 * owner）切换时立即清空，旧账号的迟到响应一律丢弃（electron-security-and-process-boundaries
 * §4–5：renderer 不持有真相）。
 */
import { useCallback, useSyncExternalStore } from 'react';
import { seedBotGroupReadState } from './botReadState';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { discardDraftTree } from '@/lib/composerDraftStore';
import { botGroupAttachmentScope } from './botGroupAttachments';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import type {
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
let refreshQueued = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let readFailures = 0;
let syncUsers = 0;
let hydratedOwner = '';
let listReadVersion = 0;
/** Pushes within this window collapse into one list read. */
const PUSH_REFRESH_DELAY_MS = 300;
/**
 * Row-level changes within a push burst are answered with one summary read per
 * changed group instead of the whole-table read: a burst from one chatting group
 * no longer re-summarizes every group in main. Create/delete, an older host
 * without the single-row read, or a burst touching every listed row falls back
 * to the whole-table read.
 */
const ROW_SUMMARY_CHANGES = new Set(['messages', 'round', 'plan', 'updated']);
let pendingSummaryIds = new Set<string>();
let pendingNeedsFullRead = false;
let unsubscribePush: (() => void) | null = null;
const listeners = new Set<() => void>();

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
  refreshQueued = false;
  cancelPushRefresh();
  cancelRetryRefresh();
  readFailures = 0;
  pendingSummaryIds = new Set();
  pendingNeedsFullRead = false;
  snapshot = EMPTY_SNAPSHOT;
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

/** A failed final push must recover even when the room has no more activity. */
function scheduleRetryRefresh(): void {
  if (syncUsers === 0 || retryTimer !== null) return;
  const requestOwner = owner;
  const requestGeneration = generation;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(readFailures++, 5));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (syncUsers === 0 || requestGeneration !== generation || !isDataOwnerGenerationCurrent(requestOwner)) return;
    refreshBotGroups();
  }, delay);
}

/** A push changed something: read once the burst has settled. */
function schedulePushRefresh(): void {
  if (pushTimer !== null) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const ids = pendingSummaryIds;
    const needsFullRead = pendingNeedsFullRead;
    pendingSummaryIds = new Set();
    pendingNeedsFullRead = false;
    if (!needsFullRead && ids.size > 0 && refreshRowsViaSummaries(ids)) return;
    refreshBotGroups();
  }, PUSH_REFRESH_DELAY_MS);
}

/**
 * Answer a burst of row-level changes with one summary read per changed group.
 * Returns false when the fast path does not apply — no single-row API on this
 * host, the list has not loaded yet, another read is in flight, or the burst
 * touches every listed row (then k requests would cost more than one
 * whole-table read) — and the caller falls back to `refreshBotGroups`.
 */
function refreshRowsViaSummaries(ids: Set<string>): boolean {
  const api = botGroupApi();
  if (!api || typeof api.getBotGroupSummary !== 'function') return false;
  if (!snapshot.loaded || inFlight) return false;
  // A locally hidden group has no visible row; its activity needs no read.
  const targetIds = [...ids].filter(id => !personalList.get(id)?.hidden);
  if (targetIds.length === 0) return true;
  if (targetIds.length >= snapshot.groups.length) return false;
  ensureOwner();
  const requestOwner = owner;
  const requestGeneration = generation;
  const isCurrent = () =>
    requestGeneration === generation && isDataOwnerGenerationCurrent(requestOwner);
  const request = (async () => {
    try {
      const rows = await Promise.all(
        targetIds.map(async (id) => [id, await api.getBotGroupSummary(id)] as const),
      );
      if (!isCurrent()) return;
      const groups = snapshot.groups.slice();
      for (const [id, row] of rows) {
        // A missing row (deleted meanwhile) or a failed read is answered by the whole list.
        if (!row.ok) {
          refreshBotGroups();
          return;
        }
        const index = groups.findIndex(group => group.id === id);
        if (index === -1) {
          refreshBotGroups();
          return;
        }
        groups[index] = row.group;
      }
      const visible = visibleGroups(groups);
      const targets = new Set(targetIds);
      seedBotGroupReadState(visible.filter(group => targets.has(group.id)));
      // An unchanged row keeps its snapshot: subscribers (sidebar, Dock badge) do not re-render.
      if (JSON.stringify(visible) === JSON.stringify(snapshot.groups)) return;
      applySnapshot({ groups: visible, loaded: true });
      persistList();
    } catch {
      if (isCurrent()) refreshBotGroups();
    }
  })();
  inFlight = request;
  void request.finally(() => {
    if (inFlight !== request) return;
    inFlight = null;
    if (refreshQueued) {
      refreshQueued = false;
      refreshBotGroups();
    }
  });
  return true;
}

function applySnapshot(next: BotGroupListSnapshot): void {
  snapshot = next;
  emit();
}

function persistList(): void {
  if (!owner.dataOwnerId || isSecondaryWindow()) return;
  void botGroupApi()?.chatDisplayCache?.({ action: 'write', key: 'groups', owner, value: snapshot.groups }).catch(() => undefined);
}

function restoreList(): void {
  const key = JSON.stringify(owner);
  if (!owner.dataOwnerId || hydratedOwner === key) return;
  hydratedOwner = key;
  const requestOwner = owner;
  const version = listReadVersion;
  void botGroupApi()?.chatDisplayCache?.({ action: 'read', key: 'groups', owner }).then(value => {
    if (!isDataOwnerGenerationCurrent(requestOwner) || listReadVersion !== version || !Array.isArray(value)) return;
    if (!value.every(row => row && typeof row.id === 'string' && typeof row.name === 'string' && Array.isArray(row.members))) return;
    applySnapshot({ groups: visibleGroups(value as BotGroupSummary[]), loaded: false });
  }).catch(() => undefined);
}

/** Re-read the list from main; concurrent calls collapse into one follow-up. */
export function refreshBotGroups(): void {
  ensureOwner();
  const api = botGroupApi();
  if (!api) return;
  restoreList();
  if (inFlight) {
    refreshQueued = true;
    return;
  }
  cancelRetryRefresh();
  const requestOwner = owner;
  const requestGeneration = generation;
  const isCurrent = () =>
    requestGeneration === generation && isDataOwnerGenerationCurrent(requestOwner);
  const request = (async () => {
    try {
      // Every change kind re-reads the list, including 'plan' (open-plan status in the row).
      const result = await api.listBotGroups();
      if (!isCurrent()) return;
      if (result.ok) { readFailures = 0; listReadVersion++; }
      else scheduleRetryRefresh();
      if (result.ok) seedBotGroupReadState(visibleGroups(result.groups));
      // An unchanged list keeps its snapshot: subscribers (sidebar, Dock badge) do not re-render.
      if (result.ok && snapshot.loaded && JSON.stringify(visibleGroups(result.groups)) === JSON.stringify(snapshot.groups)) return;
      // 失败时保留上一份列表：侧栏不因一次读失败把所有群清空。
      applySnapshot(result.ok ? { groups: visibleGroups(result.groups), loaded: true } : { ...snapshot, loaded: true });
      if (result.ok) persistList();
    } catch {
      if (isCurrent()) {
        scheduleRetryRefresh();
        applySnapshot({ ...snapshot, loaded: true });
      }
    }
  })();
  inFlight = request;
  void request.finally(() => {
    if (inFlight !== request) return;
    inFlight = null;
    if (refreshQueued) {
      refreshQueued = false;
      refreshBotGroups();
    }
  });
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
        if (payload.change === 'deleted') discardDraftTree(botGroupAttachmentScope(payload.groupId));
        if (payload.change === 'list' && payload.listState && (personalList.get(payload.groupId)?.revision ?? 0) < payload.listState.revision) {
          if (payload.listState.hidden) discardDraftTree(botGroupAttachmentScope(payload.groupId));
          personalList.set(payload.groupId, payload.listState);
          listReadVersion++;
          const groups = visibleGroups(snapshot.groups);
          seedBotGroupReadState(groups);
          applySnapshot({ ...snapshot, groups });
          persistList();
        }
        if (ROW_SUMMARY_CHANGES.has(payload.change)) pendingSummaryIds.add(payload.groupId);
        else pendingNeedsFullRead = true;
        schedulePushRefresh();
      });
    }
  }
  refreshBotGroups();
  return () => {
    syncUsers = Math.max(0, syncUsers - 1);
    if (syncUsers === 0) {
      unsubscribePush?.();
      unsubscribePush = null;
      cancelPushRefresh();
      cancelRetryRefresh();
      readFailures = 0;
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
  hydratedOwner = ''; listReadVersion++;
  unsubscribePush?.();
  unsubscribePush = null;
  syncUsers = 0;
  generation += 1;
  inFlight = null;
  refreshQueued = false;
  cancelPushRefresh();
  cancelRetryRefresh();
  readFailures = 0;
  pendingSummaryIds = new Set();
  pendingNeedsFullRead = false;
  owner = getDataOwnerGeneration();
  snapshot = EMPTY_SNAPSHOT;
  personalList.clear();
  listeners.clear();
}
