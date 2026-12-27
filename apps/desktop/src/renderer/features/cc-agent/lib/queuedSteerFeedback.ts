type SteerSnapshot = {
  messages: readonly { clientId?: string; delivery?: 'steer' | 'turn'; isPendingPersist?: boolean }[];
  pendingQueue: readonly { clientId: string }[];
  steeringQueueClientIds: readonly string[];
};

export function watchQueuedSteer(
  id: string,
  read: () => SteerSnapshot,
  subscribe: (check: () => void) => () => void,
  notify: (outcome: 'steered' | 'turn' | 'pending' | 'queued' | 'unconfirmed') => void,
) {
  const waiting = setTimeout(() => notify('pending'), 1200);
  const deadline = setTimeout(() => {
    if (confirm()) return;
    const state = read();
    cancel();
    notify(state.pendingQueue.some(item => item.clientId === id)
      && !state.steeringQueueClientIds.includes(id) ? 'queued' : 'unconfirmed');
  }, 4000);
  const unsubscribe = subscribe(confirm);

  function cancel() {
    clearTimeout(waiting);
    clearTimeout(deadline);
    unsubscribe();
  }

  function confirm() {
    const message = read().messages.findLast(m => m.clientId === id && !m.isPendingPersist);
    if (!message?.delivery) return false;
    cancel();
    notify(message.delivery === 'steer' ? 'steered' : 'turn');
    return true;
  }

  return cancel;
}

export function settleQueuedSteerWatch(
  active: Map<string, () => void>,
  clientId: string,
  cancel: () => void,
  pending: Promise<boolean>,
): Promise<boolean> {
  const stop = () => {
    if (active.get(clientId) !== cancel) return;
    cancel();
    active.delete(clientId);
  };
  return pending.then(
    (ok) => {
      if (!ok) stop();
      return ok;
    },
    () => {
      stop();
      return false;
    },
  );
}
