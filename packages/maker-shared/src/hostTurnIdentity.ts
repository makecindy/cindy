export const HOST_TURN_EVENT_TYPES: ReadonlySet<string> = new Set(['status', 'done', 'error']);

export interface HostTurnMark {
  runtime: string;
  seq: number;
}

export type HostTurnObservation = 'unstamped' | 'unordered' | 'first' | 'current' | 'next' | 'replaced' | 'stale';

interface HostTurnEventLike {
  type?: unknown;
  data?: unknown;
  hostTurn?: unknown;
}

const HOST_TURN_RUNTIME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_RETIRED_HOST_TURN_RUNTIMES = 64;

export function readHostTurn(event: HostTurnEventLike | null | undefined): HostTurnMark | null {
  const value = event?.hostTurn;
  if (!value || typeof value !== 'object') return null;
  const { runtime, seq } = value as { runtime?: unknown; seq?: unknown };
  if (typeof runtime !== 'string' || !HOST_TURN_RUNTIME_PATTERN.test(runtime)) return null;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return null;
  return { runtime, seq };
}

function startsHostTurn(event: HostTurnEventLike): boolean {
  const data = event.data;
  return event.type === 'status' && !!data && typeof data === 'object'
    && (data as { isRunning?: unknown }).isRunning === true;
}

export function createHostTurnTracker() {
  const active = new Map<string, HostTurnMark & { ended: boolean }>();
  const retiredRuntimes = new Map<string, Set<string>>();
  const adopt = (sessionId: string, mark: HostTurnMark, endsTurn: boolean, previousEnded: boolean) => {
    active.set(sessionId, { ...mark, ended: endsTurn });
    return previousEnded ? 'next' as const : 'replaced' as const;
  };
  return {
    observe(sessionId: string, event: HostTurnEventLike, endsTurn = false): HostTurnObservation {
      const mark = typeof event.type === 'string' && HOST_TURN_EVENT_TYPES.has(event.type) ? readHostTurn(event) : null;
      if (!mark) return 'unstamped';
      const current = active.get(sessionId);
      if (!current) {
        active.set(sessionId, { ...mark, ended: endsTurn });
        return 'first';
      }
      if (mark.runtime === current.runtime) {
        if (mark.seq < current.seq) return 'stale';
        if (mark.seq === current.seq) {
          if (endsTurn) current.ended = true;
          else if (startsHostTurn(event)) current.ended = false;
          return 'current';
        }
        return adopt(sessionId, mark, endsTurn, current.ended);
      }
      const retired = retiredRuntimes.get(sessionId);
      if (retired?.has(mark.runtime)) return 'stale';
      if (!startsHostTurn(event)) return 'unordered';
      const nextRetired = retired ?? new Set<string>();
      nextRetired.add(current.runtime);
      if (nextRetired.size > MAX_RETIRED_HOST_TURN_RUNTIMES) {
        const oldest = nextRetired.values().next().value;
        if (oldest !== undefined) nextRetired.delete(oldest);
      }
      retiredRuntimes.set(sessionId, nextRetired);
      return adopt(sessionId, mark, endsTurn, current.ended);
    },
    forget(sessionId: string): void {
      active.delete(sessionId);
      retiredRuntimes.delete(sessionId);
    },
    clear(): void {
      active.clear();
      retiredRuntimes.clear();
    },
  };
}
