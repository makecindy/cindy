import { randomUUID } from 'node:crypto';
import { parseAskUserFollowUpClientId, RESTORED_QUESTION_ALREADY_ANSWERED } from '@cindy/maker-shared/interaction';
import { onCurrentDbClientInstalled } from '../localDb/client/current.js';
import { verifyRestoredAsyncQuestions } from '../localDb/restoredAsyncQuestions.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { AgentIslandSessionActivity } from '../../shared/agentIsland.js';
import type {
  AwaitingQuestionCard,
  AwaitingQuestionHandoffEntry,
  PendingAsyncQuestionSnapshot,
} from './completedUnreadHandoff.js';

export interface RestoredQuestionBatch {
  batch: string;
  cards: AwaitingQuestionCard[];
}

export interface RestoredQuestionProjection {
  restoredQuestionClientIds: string[];
  restoredQuestionBatch?: string;
}

export interface RestoredQuestionLiveEntry {
  sessionId: string;
  until: number;
}

export interface RestoredQuestionsControllerPorts {
  isArchived: (sessionId: string) => boolean;
  isOrcaWorker: (sessionId: string) => boolean;
  onChanged: (sessionId: string, details: { cleared: boolean }) => void;
  verify?: (sessionId: string, cards: readonly AwaitingQuestionCard[]) => Promise<AwaitingQuestionCard[]>;
  onDbClientInstalled?: (listener: () => void) => () => void;
  logWarn?: (message: string, meta?: Record<string, unknown>) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  randomId?: () => string;
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_HANDOFF_TTL_MS = 86_400_000;

export function formatRestoredQuestionProjection(
  restored: RestoredQuestionBatch | null | undefined,
): RestoredQuestionProjection {
  return {
    restoredQuestionClientIds: restored?.cards.map((card) => card.clientId) ?? [],
    ...(restored ? { restoredQuestionBatch: restored.batch } : {}),
  };
}

export function createRestoredQuestionsController(ports: RestoredQuestionsControllerPorts) {
  const verify = ports.verify ?? verifyRestoredAsyncQuestions;
  const subscribeDbInstalled = ports.onDbClientInstalled ?? onCurrentDbClientInstalled;
  const now = ports.now ?? (() => Date.now());
  const setTimer = ports.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = ports.clearTimer ?? ((timer) => clearTimeout(timer));
  const randomId = ports.randomId ?? randomUUID;

  const batches = new Map<string, RestoredQuestionBatch>();
  const inputs = new Map<string, Set<string>>();
  const checks = new Map<string, number>();
  const pendingChecks = new Map<string, Promise<void>>();
  const dbWaits = new Map<string, () => void>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const claims = new Map<string, { clientId: string; preparing: boolean; committed: boolean }>();
  let checkSeq = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let handoffPending: Map<string, AwaitingQuestionCard[]> | null = null;
  let disposed = false;

  const stopDbWait = (sessionId: string): void => {
    dbWaits.get(sessionId)?.();
    dbWaits.delete(sessionId);
  };

  const stopRetryTimer = (sessionId: string): void => {
    const timer = retryTimers.get(sessionId);
    if (!timer) return;
    clearTimer(timer);
    retryTimers.delete(sessionId);
  };

  const stopAllWaits = (): void => {
    for (const stop of dbWaits.values()) stop();
    dbWaits.clear();
    for (const timer of retryTimers.values()) clearTimer(timer);
    retryTimers.clear();
  };

  const clearExpiryTimer = (): void => {
    if (!expiryTimer) return;
    clearTimer(expiryTimer);
    expiryTimer = undefined;
  };

  const scheduleExpiry = (): void => {
    clearExpiryTimer();
    if (disposed) return;
    const next = Math.min(...[...batches.values()].flatMap(({ cards }) => cards.map((card) => card.until)));
    if (!Number.isFinite(next)) return;
    expiryTimer = setTimer(() => {
      expiryTimer = undefined;
      if (disposed) return;
      const currentNow = now();
      const expired = [...batches].flatMap(([sessionId, { cards }]) =>
        cards.filter((card) => card.until <= currentNow).map((card) => [sessionId, card.clientId] as const))[0];
      if (expired) forgetCard(expired[0], expired[1]);
      else scheduleExpiry();
    }, Math.min(Math.max(0, next - now()), MAX_TIMER_DELAY_MS));
    expiryTimer.unref?.();
  };

  const checkSession = (sessionId: string, cards: AwaitingQuestionCard[], attempt = 0): void => {
    if (disposed) return;
    const seq = ++checkSeq;
    checks.set(sessionId, seq);
    stopRetryTimer(sessionId);
    const task = verify(sessionId, cards).then((valid) => {
      if (disposed || checks.get(sessionId) !== seq) return;
      checks.delete(sessionId);
      stopDbWait(sessionId);
      if (!valid.length || ports.isArchived(sessionId)) return;
      batches.set(sessionId, { batch: randomId(), cards: valid });
      scheduleExpiry();
      ports.onChanged(sessionId, { cleared: false });
    }, (error) => {
      if (disposed || checks.get(sessionId) !== seq) return;
      ports.logWarn?.('restored question check failed', { sessionId, attempt, error: String(error) });
      stopDbWait(sessionId);
      const stop = subscribeDbInstalled(() => {
        stop();
        if (dbWaits.get(sessionId) === stop) dbWaits.delete(sessionId);
        if (!disposed && checks.get(sessionId) === seq) checkSession(sessionId, cards);
      });
      dbWaits.set(sessionId, stop);
      if (attempt >= 2) return;
      const timer = setTimer(() => {
        if (retryTimers.get(sessionId) === timer) retryTimers.delete(sessionId);
        if (!disposed && checks.get(sessionId) === seq) checkSession(sessionId, cards, attempt + 1);
      }, 2_000 * 4 ** attempt);
      timer.unref?.();
      retryTimers.set(sessionId, timer);
    });
    const tracked = task.finally(() => {
      if (pendingChecks.get(sessionId) === tracked) pendingChecks.delete(sessionId);
    });
    pendingChecks.set(sessionId, tracked);
  };

  const forgetSession = (sessionId: string): boolean => {
    checks.delete(sessionId);
    pendingChecks.delete(sessionId);
    stopDbWait(sessionId);
    stopRetryTimer(sessionId);
    inputs.delete(sessionId);
    handoffPending?.delete(sessionId);
    if (!batches.delete(sessionId)) return false;
    scheduleExpiry();
    ports.onChanged(sessionId, { cleared: true });
    return true;
  };

  const forgetCard = (sessionId: string, clientId: string): void => {
    const current = batches.get(sessionId);
    if (!current?.cards.some((card) => card.clientId === clientId)) return;
    const cards = current.cards.filter((card) => card.clientId !== clientId);
    if (!cards.length) {
      forgetSession(sessionId);
      return;
    }
    batches.set(sessionId, { ...current, cards });
    scheduleExpiry();
    ports.onChanged(sessionId, { cleared: false });
  };

  const restoredFollowUpCard = (sessionId: string, clientId: unknown): AwaitingQuestionCard | undefined => {
    const requestId = parseAskUserFollowUpClientId(clientId);
    return requestId ? batches.get(sessionId)?.cards.find((card) => card.requestId === requestId) : undefined;
  };

  const list = (sessionId: string): RestoredQuestionBatch | null => {
    const current = batches.get(sessionId);
    const currentNow = now();
    const cards = current?.cards.filter((card) => card.until > currentNow) ?? [];
    return current && cards.length && !ports.isArchived(sessionId) ? { batch: current.batch, cards } : null;
  };

  const listLiveEntries = (currentNow = now()): RestoredQuestionLiveEntry[] =>
    [...batches].flatMap(([sessionId, { cards }]) => {
      if (ports.isArchived(sessionId)) return [];
      const until = Math.max(...cards.map((card) => card.until));
      return until <= currentNow ? [] : [{ sessionId, until }];
    });

  const showsRestoredAwaiting = (
    sessionId: string,
    phase: unknown,
    restored: ReadonlySet<string>,
  ): boolean => restored.has(sessionId) && phase !== 'running' && phase !== 'needs-interaction';

  const withRestoredAwaiting = (
    activityList: readonly AgentIslandSessionActivity[],
    restored: ReadonlySet<string>,
  ): AgentIslandSessionActivity[] => {
    if (!restored.size) return [...activityList];
    const listed = new Set(activityList.map((activity) => activity.sessionId));
    const missing = [...restored]
      .filter((sessionId) => !listed.has(sessionId))
      .map((sessionId) => ({
        sessionId,
        phase: 'needs-interaction',
        attention: true,
        compactDetail: '',
        isTurnRunning: false,
      }) as AgentIslandSessionActivity);
    return [
      ...activityList.map((activity) => {
        if (!showsRestoredAwaiting(activity.sessionId, activity.phase, restored)) return activity;
        const { completionToken: _completionToken, ...rest } = activity;
        return { ...rest, phase: 'needs-interaction' as const, attention: true, isTurnRunning: false, currentActionSummary: null };
      }),
      ...missing,
    ];
  };

  const reset = (): void => {
    checkSeq += 1;
    batches.clear();
    inputs.clear();
    handoffPending = null;
    checks.clear();
    pendingChecks.clear();
    stopAllWaits();
    claims.clear();
    clearExpiryTimer();
  };

  return {
    hydrate(awaitingQuestions: readonly AwaitingQuestionHandoffEntry[]): void {
      reset();
      if (disposed) return;
      for (const { sessionId, questions } of awaitingQuestions) {
        if (ports.isArchived(sessionId) || !questions?.length) continue;
        checkSession(sessionId, questions);
      }
      scheduleExpiry();
    },

    collectForHandoff(
      listPending: () => PendingAsyncQuestionSnapshot[],
      activityTimestampOf: (sessionId: string, currentNow: number) => number | undefined,
      isFollowUpQueued?: (sessionId: string, requestId: string) => boolean,
    ): AwaitingQuestionHandoffEntry[] {
      const currentNow = now();
      const awaiting = new Map([...batches].map(([sessionId, { cards }]) => [sessionId, [...cards]]));
      if (!handoffPending) {
        handoffPending = new Map();
        let pending: PendingAsyncQuestionSnapshot[] = [];
        try {
          pending = listPending();
        } catch (error) {
          ports.logWarn?.('async question handoff list failed', { error: String(error) });
        }
        for (const { sessionId, minutes, questions } of pending) {
          const from = activityTimestampOf(sessionId, currentNow);
          if (from === undefined || ports.isOrcaWorker(sessionId)) continue;
          const until = Math.min(minutes > 0 ? from + minutes * 60_000 : Infinity, currentNow + MAX_HANDOFF_TTL_MS);
          handoffPending.set(sessionId, questions.map((card) => ({ ...card, until })));
        }
      }
      for (const [sessionId, pendingCards] of handoffPending) {
        const cards = awaiting.get(sessionId) ?? [];
        for (const card of pendingCards) {
          if (!cards.some((item) => item.clientId === card.clientId)) cards.push(card);
        }
        awaiting.set(sessionId, cards);
      }
      return [...awaiting].flatMap(([sessionId, cards]) => {
        const live = cards.filter((card) =>
          card.until > currentNow && isFollowUpQueued?.(sessionId, card.requestId) !== true);
        return live.length && !ports.isArchived(sessionId)
          ? [{ sessionId, until: Math.max(...live.map((card) => card.until)), questions: live }]
          : [];
      });
    },

    forgetSession,
    forgetCard,

    noteUserInput(sessionId: string, clientId: string): void {
      if (!batches.has(sessionId) && !handoffPending?.has(sessionId)) return;
      const tracked = inputs.get(sessionId) ?? new Set<string>();
      tracked.add(clientId);
      inputs.set(sessionId, tracked);
    },

    noteInputAccepted(sessionId: string, clientId: string): void {
      const requestId = parseAskUserFollowUpClientId(clientId);
      const claim = requestId ? claims.get(`${sessionId}\u0000${requestId}`) : undefined;
      if (requestId) {
        if (claim?.clientId === clientId) claim.committed = true;
        inputs.get(sessionId)?.delete(clientId);
        const card = restoredFollowUpCard(sessionId, clientId);
        if (card) forgetCard(sessionId, card.clientId);
        return;
      }
      if (inputs.get(sessionId)?.has(clientId)) forgetSession(sessionId);
    },

    noteAcceptedUserInput(sessionId: string): void {
      forgetSession(sessionId);
    },

    claimFollowUp(
      sessionId: string,
      clientId: string,
      isQueued: (clientId: string) => boolean,
      fromRestoredBar = false,
      hasQueuedFollowUp?: (requestId: string, excludeClientId: string) => boolean,
    ): void {
      const requestId = parseAskUserFollowUpClientId(clientId);
      if (!requestId) return;
      const key = `${sessionId}\u0000${requestId}`;
      const claimed = claims.get(key);
      if (claimed?.clientId === clientId || isQueued(clientId)) return;
      const card = restoredFollowUpCard(sessionId, clientId);
      const queuedElsewhere = hasQueuedFollowUp?.(requestId, clientId) === true;
      const answeredElsewhere = queuedElsewhere
        || (!!claimed && (claimed.committed || claimed.preparing || isQueued(claimed.clientId)));
      if ((fromRestoredBar && !card) || (answeredElsewhere && (card || queuedElsewhere))) {
        throwIpcError('PRECONDITION_FAILED', RESTORED_QUESTION_ALREADY_ANSWERED);
      }
      if (card) claims.set(key, { clientId, preparing: true, committed: false });
    },

    settleFollowUp(
      sessionId: string,
      clientId: string,
      isQueued: (clientId: string) => boolean,
    ): void {
      const key = `${sessionId}\u0000${parseAskUserFollowUpClientId(clientId)}`;
      const claimed = claims.get(key);
      if (claimed?.clientId !== clientId || claimed.committed) return;
      if (isQueued(clientId)) claimed.preparing = false;
      else claims.delete(key);
    },

    releaseFollowUp(sessionId: string, clientId: string): void {
      const requestId = parseAskUserFollowUpClientId(clientId);
      const key = `${sessionId}\u0000${requestId}`;
      const claimed = requestId ? claims.get(key) : undefined;
      if (claimed?.clientId === clientId && !claimed.committed) claims.delete(key);
    },

    async refresh(sessionId: string): Promise<void> {
      const currentBefore = batches.get(sessionId);
      if (!currentBefore) {
        const inflight = pendingChecks.get(sessionId);
        if (inflight) await inflight;
        return;
      }
      const valid = await verify(sessionId, currentBefore.cards);
      const latest = batches.get(sessionId);
      if (disposed || latest !== currentBefore || valid.length === currentBefore.cards.length) return;
      if (!valid.length) {
        forgetSession(sessionId);
        return;
      }
      batches.set(sessionId, { ...currentBefore, cards: valid });
      scheduleExpiry();
      ports.onChanged(sessionId, { cleared: false });
    },

    list,
    batches,
    projection: (sessionId: string): RestoredQuestionProjection => formatRestoredQuestionProjection(list(sessionId)),
    dismiss(sessionId: string, batch: string): boolean {
      if (batches.get(sessionId)?.batch !== batch) return false;
      forgetSession(sessionId);
      return true;
    },
    listSessionIds: (currentNow = now()): string[] => listLiveEntries(currentNow).map(({ sessionId }) => sessionId),
    listLiveEntries,
    hasAny: (): boolean => batches.size > 0,
    hasSession: (sessionId: string): boolean => batches.has(sessionId),
    sessionIds: (): IterableIterator<string> => batches.keys(),
    showsRestoredAwaiting,
    withRestoredAwaiting,
    reset,
    dispose(): void {
      disposed = true;
      reset();
    },
  };
}
