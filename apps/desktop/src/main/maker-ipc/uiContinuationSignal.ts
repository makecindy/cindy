export type UiTurnAttributionListener = (sessionId: string, clientId: string) => void;
export type UiSessionListener = (sessionId: string) => void;

const retryListeners = new Set<UiTurnAttributionListener>();
const dispatchingListeners = new Set<UiTurnAttributionListener>();
const undispatchedListeners = new Set<UiTurnAttributionListener>();
const interventionListeners = new Set<UiSessionListener>();

function fanout<T extends (...args: never[]) => void>(set: Set<T>, invoke: (listener: T) => void) {
  for (const listener of [...set]) {
    try {
      invoke(listener);
    } catch {
    }
  }
}

export function onUiContinuation(listener: UiTurnAttributionListener): () => void {
  retryListeners.add(listener);
  return () => {
    retryListeners.delete(listener);
  };
}

export function publishUiContinuation(sessionId: string, clientId: string): void {
  fanout(retryListeners, (l) => l(sessionId, clientId));
}

export function onUiTurnDispatching(listener: UiTurnAttributionListener): () => void {
  dispatchingListeners.add(listener);
  return () => {
    dispatchingListeners.delete(listener);
  };
}

export function publishUiTurnDispatching(sessionId: string, clientId: string): void {
  fanout(dispatchingListeners, (l) => l(sessionId, clientId));
}

export function onUiTurnUndispatched(listener: UiTurnAttributionListener): () => void {
  undispatchedListeners.add(listener);
  return () => {
    undispatchedListeners.delete(listener);
  };
}

export function publishUiTurnUndispatched(sessionId: string, clientId: string): void {
  fanout(undispatchedListeners, (l) => l(sessionId, clientId));
}

export function onUiSessionIntervention(listener: UiSessionListener): () => void {
  interventionListeners.add(listener);
  return () => {
    interventionListeners.delete(listener);
  };
}

export function publishUiSessionIntervention(sessionId: string): void {
  fanout(interventionListeners, (l) => l(sessionId));
}

export function resetUiContinuationListenersForTest(): void {
  retryListeners.clear();
  dispatchingListeners.clear();
  undispatchedListeners.clear();
  interventionListeners.clear();
}
