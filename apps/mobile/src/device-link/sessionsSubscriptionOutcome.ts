export type SessionsSubscriptionOutcome = 'acknowledged' | 'appNotRunning';
type Listener = (deviceId: string, outcome: SessionsSubscriptionOutcome) => void;

const listeners = new Set<Listener>();

export function onSessionsSubscriptionOutcome(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifySessionsSubscriptionOutcome(deviceId: string, outcome: SessionsSubscriptionOutcome): void {
  for (const listener of [...listeners]) listener(deviceId, outcome);
}
