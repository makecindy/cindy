export type TaskPrArchiveStatus = 'disabled' | 'waiting' | 'ready';
export interface TaskArchiveSnapshot {
  status: TaskPrArchiveStatus;
  hasUnmergedPr?: true;
  optedOut?: true;
  humanRevision?: string;
}

export type ReadTaskArchiveStatus = () => Promise<TaskPrArchiveStatus>;
type LeaveCheck = (isCurrent: () => boolean, readStatus: ReadTaskArchiveStatus) => Promise<'waiting' | void>;
interface Departure {
  continuedWithoutCard: boolean;
  read: () => Promise<TaskArchiveSnapshot>;
  isOwnerCurrent: () => boolean;
}

type Listener = (sessionId: string) => void;

export type GhostCardTaskAutoArchiveState = 'inactive' | 'pending' | 'cancelled';

export interface GhostCardTaskAutoArchive {
  requestArchive(sessionId: string): void;
  onArchiveRequest(listener: Listener): () => void;
  onChange(listener: Listener): () => void;
  enable(sessionId: string): () => boolean;
  setArmed(sessionId: string, cardId: string, on: boolean, observedMerge?: boolean): void;
  armedCards(sessionId: string): string[];
  getState(sessionId: string): GhostCardTaskAutoArchiveState;
  isPending(sessionId: string): boolean;
  cancel(sessionId: string): void;
  resetAfterRestore(sessionId: string): void;
  cancelPending(sessionId: string): void;
  noteUserMessage(sessionId: string, clientId: string | null): void;
  checkAfterLeave(sessionId: string, departure: Departure, check: LeaveCheck): void;
}

export function createGhostCardTaskAutoArchive(): GhostCardTaskAutoArchive {
  const archiveRequests = new Set<Listener>();
  const changeListeners = new Set<Listener>();
  const enabledViews = new Map<string, { count: number; lastMessage?: string | null; continuedWithoutCard: boolean }>();
  const armed = new Map<string, { cards: Set<string>; baseline: string | null | undefined }>();
  const left = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  const stopChecking = (id: string) => {
    clearTimeout(left.get(id)?.timer);
    left.delete(id);
  };
  const cancelled = new Set<string>();

  const changed = (sessionId: string): void => {
    for (const listener of changeListeners) listener(sessionId);
  };
  const clearCycle = (sessionId: string): boolean => {
    const wasArmed = armed.delete(sessionId);
    const wasCancelled = cancelled.delete(sessionId);
    return wasArmed || wasCancelled;
  };
  const getState = (sessionId: string): GhostCardTaskAutoArchiveState => {
    if (!enabledViews.has(sessionId) || !armed.has(sessionId)) return 'inactive';
    return cancelled.has(sessionId) ? 'cancelled' : 'pending';
  };
  const isPending = (sessionId: string) => getState(sessionId) === 'pending';
  const cancel = (sessionId: string): void => {
    stopChecking(sessionId);
    if (cancelled.has(sessionId)) return;
    cancelled.add(sessionId);
    changed(sessionId);
  };

  return {
    requestArchive(sessionId) {
      for (const listener of archiveRequests) listener(sessionId);
    },
    onArchiveRequest(listener) {
      archiveRequests.add(listener);
      return () => { archiveRequests.delete(listener); };
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    },
    enable(sessionId) {
      stopChecking(sessionId);
      const view = enabledViews.get(sessionId) ?? { count: 0, continuedWithoutCard: false };
      view.count += 1;
      enabledViews.set(sessionId, view);
      changed(sessionId);
      return () => {
        view.count -= 1;
        if (view.count > 0) return false;
        enabledViews.delete(sessionId);
        changed(sessionId);
        return view.continuedWithoutCard;
      };
    },
    setArmed(sessionId, cardId, on, observedMerge) {
      const entry = armed.get(sessionId);
      if (on) {
        if (!entry) {
          const view = enabledViews.get(sessionId);
          if (observedMerge && view) clearCycle(sessionId);
          armed.set(sessionId, { cards: new Set([cardId]), baseline: view?.lastMessage });
          if (view?.continuedWithoutCard) {
            view.continuedWithoutCard = false;
            if (!observedMerge) cancelled.add(sessionId);
          }
          changed(sessionId);
        } else entry.cards.add(cardId);
        return;
      }
      if (!entry?.cards.delete(cardId) || entry.cards.size > 0) return;
      if (clearCycle(sessionId)) changed(sessionId);
    },
    armedCards(sessionId) {
      return [...(armed.get(sessionId)?.cards ?? [])];
    },
    getState,
    isPending,
    cancel,
    resetAfterRestore(sessionId) {
      stopChecking(sessionId);
      if (clearCycle(sessionId)) changed(sessionId);
    },
    cancelPending(sessionId) {
      if (isPending(sessionId)) cancel(sessionId);
      else {
        const view = enabledViews.get(sessionId);
        if (view && !armed.has(sessionId)) view.continuedWithoutCard = true;
      }
    },
    noteUserMessage(sessionId, clientId) {
      const view = enabledViews.get(sessionId);
      if (!view) return;
      const entry = armed.get(sessionId);
      if (clientId === null && (view.lastMessage != null || entry?.baseline != null)) return;
      if (!entry && clientId !== null && view.lastMessage !== undefined && clientId !== view.lastMessage)
        view.continuedWithoutCard = true;
      view.lastMessage = clientId;
      if (!entry) return;
      if (entry.baseline === undefined) entry.baseline = clientId;
      else if (entry.baseline !== clientId) cancel(sessionId);
    },
    checkAfterLeave(sessionId, { continuedWithoutCard, read, isOwnerCurrent }, check) {
      if (enabledViews.has(sessionId) || !isOwnerCurrent()) return;
      stopChecking(sessionId);
      const visit: { timer?: ReturnType<typeof setTimeout> } = {};
      left.set(sessionId, visit);
      const ownsVisit = () => left.get(sessionId) === visit;
      const current = () => ownsVisit() && isOwnerCurrent();
      let baseline: string | undefined;
      let confirmedMerged = false;
      const readStatus: ReadTaskArchiveStatus = async () => {
        if (!current()) return 'disabled';
        const { status, hasUnmergedPr, optedOut, humanRevision } = await read();
        if (!current()) return 'disabled';
        if ((status === 'waiting' && hasUnmergedPr) || (status === 'disabled' && optedOut)) {
          confirmedMerged = false;
          continuedWithoutCard = false;
          if (clearCycle(sessionId)) changed(sessionId);
        }
        if (status === 'disabled' || cancelled.has(sessionId)) return 'disabled';
        baseline ??= humanRevision;
        const continuedAfterLeave = baseline !== humanRevision;
        if ((continuedWithoutCard && status === 'ready') || (confirmedMerged && continuedAfterLeave)) {
          cancel(sessionId);
          return 'disabled';
        }
        if (status === 'ready') confirmedMerged = true;
        return continuedAfterLeave ? 'disabled' : status;
      };
      const run = async () => {
        try {
          if (current() && await check(current, readStatus) === 'waiting' && current()) {
            visit.timer = setTimeout(() => void run(), 5 * 60_000);
            return;
          }
        } catch {
        }
        if (ownsVisit()) stopChecking(sessionId);
      };
      void run();
    },
  };
}
