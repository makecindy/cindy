import { EXECUTION_PAUSE_LOCK_ID, isQueueEffectivelyPaused, queueMoveAnchor } from '@cindy/maker-shared/queue';
import { moveQueueItemState, removeFromQueueState } from './makerQueueState';
import type { SessionChatState } from './makerChatStore';

type Revise = (state: SessionChatState) => SessionChatState;
type QueueChange = (state: SessionChatState) => { state: SessionChatState; undo: Revise } | null;

interface PendingQueueChange {
  change: QueueChange;
  undo: Revise | null;
  replayed: boolean;
}

const pendingBySession = new Map<string, Set<PendingQueueChange>>();

function run(entry: PendingQueueChange, state: SessionChatState): SessionChatState {
  const result = entry.change(state);
  entry.undo = result?.undo ?? null;
  return result?.state ?? state;
}

export function beginQueueChange(
  sessionId: string,
  change: QueueChange,
  update: (revise: Revise) => void,
): { settle(): void; contradicted(): boolean; revert(): void } {
  const entry: PendingQueueChange = { change, undo: null, replayed: false };
  const entries = pendingBySession.get(sessionId) ?? new Set<PendingQueueChange>();
  entries.add(entry);
  pendingBySession.set(sessionId, entries);
  update((state) => run(entry, state));
  const settle = () => {
    const current = pendingBySession.get(sessionId);
    if (current?.delete(entry) && current.size === 0) pendingBySession.delete(sessionId);
  };
  return {
    settle,
    contradicted: () => entry.replayed && entry.undo !== null,
    revert: () => {
      settle();
      if (entry.undo) update(entry.undo);
      entry.undo = null;
    },
  };
}

export function replayQueueChanges(sessionId: string, state: SessionChatState): SessionChatState {
  let next = state;
  for (const entry of pendingBySession.get(sessionId) ?? []) {
    next = run(entry, next);
    entry.replayed = true;
  }
  return next;
}

export function clearQueueChanges(sessionId?: string): void {
  for (const id of sessionId === undefined ? [...pendingBySession.keys()] : [sessionId]) {
    for (const entry of pendingBySession.get(id) ?? []) entry.undo = null;
    pendingBySession.delete(id);
  }
}

const indexOf = (state: SessionChatState, clientId: string) =>
  state.pendingQueue.findIndex((item) => item.clientId === clientId);

export function removeQueueRow(clientId: string): QueueChange {
  return (state) => {
    const index = indexOf(state, clientId);
    const next = removeFromQueueState(state, clientId);
    const row = state.pendingQueue[index];
    if (!row || next === state) return null;
    const previousId = state.pendingQueue[index - 1]?.clientId;
    return {
      state: next,
      undo: (current) => {
        if (indexOf(current, clientId) >= 0) return current;
        const pendingQueue = [...current.pendingQueue];
        pendingQueue.splice(previousId === undefined ? 0 : indexOf(current, previousId) + 1 || index, 0, row);
        return {
          ...current,
          pendingQueue,
          queuePaused: current.queuePaused || (state.queuePaused && !next.queuePaused),
          ...(state.error !== next.error && current.error === null
            ? { error: state.error, errorRetryText: state.errorRetryText } : {}),
        };
      },
    };
  };
}

export function moveQueueRow(clientId: string, anchor: ReturnType<typeof queueMoveAnchor>): QueueChange {
  return (state) => {
    if (!anchor) return null;
    const anchorIndex = indexOf(state, 'beforeClientId' in anchor ? anchor.beforeClientId : anchor.afterClientId);
    if (anchorIndex < 0) return null;
    const next = moveQueueItemState(state, clientId, 'beforeClientId' in anchor ? anchorIndex : anchorIndex + 1);
    if (next === state) return null;
    const followingId = state.pendingQueue[indexOf(state, clientId) + 1]?.clientId;
    return {
      state: next,
      undo: (current) => {
        const following = followingId === undefined ? -1 : indexOf(current, followingId);
        return moveQueueItemState(current, clientId, following < 0 ? current.pendingQueue.length : following);
      },
    };
  };
}

export function holdQueueRows(clientId: string | null, releaseClientId?: string): QueueChange {
  const held = clientId !== null;
  const withHeld = (state: SessionChatState, ids: ReadonlySet<string>, value: boolean) => ({
    ...state,
    pendingQueue: state.pendingQueue.map((item) => ids.has(item.clientId) ? { ...item, held: value || undefined } : item),
  });
  return (state) => {
    const ids = new Set(state.pendingQueue
      .filter((item) => (item.held === true) !== held && (held
        ? item.clientId === clientId
        : releaseClientId === undefined || item.clientId === releaseClientId))
      .map((item) => item.clientId));
    return ids.size === 0 ? null : {
      state: withHeld(state, ids, held),
      undo: (current) => withHeld(current, ids, !held),
    };
  };
}

export function resumeQueueRows(): QueueChange {
  return (state) => {
    if (!isQueueEffectivelyPaused(state)) return null;
    const executionPaused = state.queueInteractionLocks.includes(EXECUTION_PAUSE_LOCK_ID);
    return {
      state: {
        ...state,
        queuePaused: false,
        queueInteractionLocks: state.queueInteractionLocks.filter((id) => id !== EXECUTION_PAUSE_LOCK_ID),
      },
      undo: (current) => ({
        ...current,
        queuePaused: current.queuePaused || state.queuePaused,
        queueInteractionLocks: executionPaused && !current.queueInteractionLocks.includes(EXECUTION_PAUSE_LOCK_ID)
          ? [...current.queueInteractionLocks, EXECUTION_PAUSE_LOCK_ID] : current.queueInteractionLocks,
      }),
    };
  };
}

export function steerQueueRow(clientId: string): QueueChange {
  return (state) => indexOf(state, clientId) < 0 || state.steeringQueueClientIds.includes(clientId) ? null : {
    state: { ...state, steeringQueueClientIds: [...state.steeringQueueClientIds, clientId] },
    undo: (current) => ({
      ...current,
      steeringQueueClientIds: current.steeringQueueClientIds.filter((id) => id !== clientId),
    }),
  };
}
