export type SessionSwitchDirection = 'previous' | 'next';

type Listener = (direction: SessionSwitchDirection) => void;

const listeners = new Set<Listener>();

export function requestSessionSwitch(direction: SessionSwitchDirection): void {
  for (const listener of listeners) {
    try {
      listener(direction);
    } catch {
    }
  }
}

export function onRequestSessionSwitch(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type SessionSwitchTarget = { kind: 'session'; sessionId: string } | { kind: 'new-task' };

export function pickAdjacentSessionId(
  visibleSessionIds: readonly string[],
  activeId: string | null,
  direction: SessionSwitchDirection,
): SessionSwitchTarget | null {
  const stops: SessionSwitchTarget[] = [
    { kind: 'new-task' },
    ...visibleSessionIds.map((sessionId) => ({ kind: 'session' as const, sessionId })),
  ];
  const index = activeId
    ? stops.findIndex((stop) => stop.kind === 'session' && stop.sessionId === activeId)
    : 0;
  if (index < 0) return null;
  const target = index + (direction === 'next' ? 1 : -1);
  if (target < 0 || target >= stops.length) return null;
  return stops[target] ?? null;
}
