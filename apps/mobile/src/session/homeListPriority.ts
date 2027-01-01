import {
  LIVE_TASK_PRIORITY,
  liveTaskPriorityRank,
} from '@cindy/maker-shared/live-task-priority';
import { pendingSessionInterruptionKind } from '@cindy/maker-shared/session-activity';
import {
  inboxAttentionSignals,
  type OfflineInboxSignalIndex,
  type OfflineInboxSignals,
} from './offlineInboxSignals';
import type { RemoteSessionListItem } from './sessionList';

export type HomeListSortBy = 'recency' | 'priority' | 'created';
export type HomeStatusFilter = 'active' | 'archived' | 'all';

export interface HomeListPriorityContext {
  runningSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  waitingSessionIds: ReadonlySet<string>;
  heldPriorityRanks?: ReadonlyMap<string, number>;
  recentlyViewedAtMs?: ReadonlyMap<string, number>;
  offlineSignals?: OfflineInboxSignalIndex;
}

export interface ViewedPriorityHoldState {
  prevViewedId?: string;
  heldPriorityRanks: Map<string, number>;
  recentlyViewedAtMs: Map<string, number>;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export const EMPTY_HOME_PRIORITY_CONTEXT: HomeListPriorityContext = {
  runningSessionIds: EMPTY_ID_SET,
  unreadSessionIds: EMPTY_ID_SET,
  waitingSessionIds: EMPTY_ID_SET,
};

export function createViewedPriorityHoldState(): ViewedPriorityHoldState {
  return {
    heldPriorityRanks: new Map(),
    recentlyViewedAtMs: new Map(),
  };
}

export const homeViewedPriorityHold = createViewedPriorityHoldState();

export function naturalPriorityRankForId(
  sessionId: string,
  ctx: Pick<HomeListPriorityContext, 'runningSessionIds' | 'unreadSessionIds' | 'waitingSessionIds'>,
): number {
  return liveTaskPriorityRank({
    running: ctx.runningSessionIds.has(sessionId),
    unread: ctx.unreadSessionIds.has(sessionId),
    waiting: ctx.waitingSessionIds.has(sessionId),
  });
}

function viewedPriorityRank(natural: number, held: number | undefined): number {
  if (natural === LIVE_TASK_PRIORITY.running) return natural;
  return held === undefined ? natural : Math.min(natural, held);
}

export function sessionPriorityRank(sessionId: string, ctx: HomeListPriorityContext): number {
  const natural = naturalPriorityRankForId(sessionId, ctx);
  const held = ctx.heldPriorityRanks?.get(sessionId);
  return viewedPriorityRank(natural, held);
}

export function advanceViewedPriorityHold(
  state: ViewedPriorityHoldState,
  viewedSessionId: string | undefined,
  ctx: Pick<HomeListPriorityContext, 'runningSessionIds' | 'unreadSessionIds' | 'waitingSessionIds'>,
  nowMs: number,
): ViewedPriorityHoldState {
  if (state.prevViewedId && state.prevViewedId !== viewedSessionId) {
    if (state.heldPriorityRanks.get(state.prevViewedId) === LIVE_TASK_PRIORITY.unread) {
      state.recentlyViewedAtMs.set(state.prevViewedId, nowMs);
    }
    state.heldPriorityRanks.delete(state.prevViewedId);
  }
  if (viewedSessionId) {
    const natural = naturalPriorityRankForId(viewedSessionId, ctx);
    const held = state.heldPriorityRanks.get(viewedSessionId);
    state.heldPriorityRanks.set(viewedSessionId, viewedPriorityRank(natural, held));
  }
  state.prevViewedId = viewedSessionId;
  return state;
}

export function advanceCurrentViewedPriorityHold(
  state: ViewedPriorityHoldState,
  ctx: Pick<HomeListPriorityContext, 'runningSessionIds' | 'unreadSessionIds' | 'waitingSessionIds'>,
  nowMs: number,
): boolean {
  const viewedSessionId = state.prevViewedId;
  if (!viewedSessionId) return false;
  const previousRank = state.heldPriorityRanks.get(viewedSessionId);
  advanceViewedPriorityHold(state, viewedSessionId, ctx, nowMs);
  return state.heldPriorityRanks.get(viewedSessionId) !== previousRank;
}

export function holdViewedPriorityRank(
  state: ViewedPriorityHoldState,
  sessionId: string,
  ctx: Pick<HomeListPriorityContext, 'runningSessionIds' | 'unreadSessionIds' | 'waitingSessionIds'>,
): void {
  const natural = naturalPriorityRankForId(sessionId, ctx);
  const held = state.heldPriorityRanks.get(sessionId);
  state.heldPriorityRanks.set(sessionId, viewedPriorityRank(natural, held));
}

export function sessionPriorityRecencyMs(
  sessionId: string,
  activityMs: number,
  ctx: HomeListPriorityContext,
): number {
  if (naturalPriorityRankForId(sessionId, ctx) !== LIVE_TASK_PRIORITY.rest) return activityMs;
  const viewedAt = ctx.recentlyViewedAtMs?.get(sessionId) ?? 0;
  return Math.max(activityMs, viewedAt);
}

export function activityMsFromIso(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function homePrioritySignals(
  item: RemoteSessionListItem,
  offline: OfflineInboxSignals | undefined,
): { waiting: boolean; unread: boolean } {
  const live = inboxAttentionSignals(item.liveActivity, item.pendingInteractionCount);
  return {
    waiting: live.waiting || offline?.waiting === true || pendingSessionInterruptionKind(item.session) === 'awaiting-answer',
    unread: live.unread || offline?.unread === true || (item.scheduleInfo?.unreadCount ?? 0) > 0,
  };
}

export function collectHomePriorityContext(
  items: readonly RemoteSessionListItem[],
  runningSessionIds: ReadonlySet<string>,
  hold: ViewedPriorityHoldState,
  offlineSignals?: OfflineInboxSignalIndex,
): HomeListPriorityContext {
  const unreadSessionIds = new Set<string>();
  const waitingSessionIds = new Set<string>();
  const offlineRunningIds = new Set<string>();
  const collect = (item: RemoteSessionListItem, rowSessionId: string) => {
    const offline = offlineSignals?.get(item.session.id);
    const signals = homePrioritySignals(item, offline);
    if (signals.waiting) waitingSessionIds.add(rowSessionId);
    if (signals.unread) unreadSessionIds.add(rowSessionId);
    if (offline?.running || item.scheduleInfo?.runningBeforeOffline) offlineRunningIds.add(item.session.id);
  };
  for (const item of items) {
    for (const member of item.automationGroup?.items ?? []) {
      if (member !== item) collect(member, item.session.id);
    }
    collect(item, item.session.id);
  }
  return {
    heldPriorityRanks: hold.heldPriorityRanks,
    recentlyViewedAtMs: hold.recentlyViewedAtMs,
    offlineSignals,
    runningSessionIds: offlineRunningIds.size > 0
      ? new Set([...runningSessionIds, ...offlineRunningIds])
      : runningSessionIds,
    unreadSessionIds,
    waitingSessionIds,
  };
}

export function collectInboxHomePriorityContext(
  items: readonly RemoteSessionListItem[],
  runningSessionIds: ReadonlySet<string>,
  hold: ViewedPriorityHoldState,
  offlineSignals?: OfflineInboxSignalIndex,
): HomeListPriorityContext {
  return collectHomePriorityContext(
    items.flatMap(item => item.automationGroup?.items ?? [item]),
    runningSessionIds,
    hold,
    offlineSignals,
  );
}

export const __testing = {
  LIVE_TASK_PRIORITY,
  resetHomeViewedPriorityHold() {
    homeViewedPriorityHold.prevViewedId = undefined;
    homeViewedPriorityHold.heldPriorityRanks.clear();
    homeViewedPriorityHold.recentlyViewedAtMs.clear();
  },
};
