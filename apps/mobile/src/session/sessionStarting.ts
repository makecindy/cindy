import type { InputProjection } from '@/session/types';

export const SESSION_STARTING_TTL_MS = 120_000;

interface StartingSession {
  clientId: string;
  previousCompletionToken: string | undefined;
  timer: ReturnType<typeof setTimeout>;
}

export function isInputHeldByHost(projection: Partial<InputProjection> | null | undefined): boolean {
  return projection?.accepted === false
    || projection?.queuePaused === true
    || !!projection?.error
    || !!projection?.credentialSwitchWait
    || !!projection?.usageLimitWait;
}

export interface SessionStartingSink {
  mark(sessionId: string, clientId: string): void;
  clear(sessionId: string, clientId?: string): void;
}

let sink: SessionStartingSink | undefined;

export function setSessionStartingSink(next: SessionStartingSink): void {
  sink = next;
}

export function beginSessionStart(sessionId: string, clientId: string): void {
  sink?.mark(sessionId, clientId);
}

export function goalStartId(sessionId: string): string {
  return `goal:${sessionId}`;
}

export function cancelSessionStart(sessionId: string, clientId?: string): void {
  sink?.clear(sessionId, clientId);
}

export async function trackSessionStart<T>(
  sessionId: string,
  clientId: string,
  send: () => Promise<T>,
  isHeld: (result: T) => boolean,
): Promise<T> {
  beginSessionStart(sessionId, clientId);
  try {
    const result = await send();
    if (isHeld(result)) cancelSessionStart(sessionId, clientId);
    return result;
  } catch (error) {
    cancelSessionStart(sessionId, clientId);
    throw error;
  }
}

export function createSessionStartingTracker(onExpire: (sessionId: string) => void) {
  const starting = new Map<string, StartingSession>();
  const clear = (sessionId: string, clientId?: string): boolean => {
    const entry = starting.get(sessionId);
    if (!entry || (clientId !== undefined && entry.clientId !== clientId)) return false;
    clearTimeout(entry.timer);
    return starting.delete(sessionId);
  };
  return {
    mark(sessionId: string, clientId: string, previousCompletionToken: string | undefined): boolean {
      const added = !clear(sessionId);
      starting.set(sessionId, {
        clientId,
        previousCompletionToken,
        timer: setTimeout(() => {
          if (clear(sessionId, clientId)) onExpire(sessionId);
        }, SESSION_STARTING_TTL_MS),
      });
      return added;
    },
    clear,
    settle(sessionId: string, completionToken: string | undefined): boolean {
      const entry = starting.get(sessionId);
      if (!entry) return false;
      if (completionToken !== undefined && completionToken === entry.previousCompletionToken) return false;
      return clear(sessionId);
    },
    has: (sessionId: string): boolean => starting.has(sessionId),
    reset(): void {
      for (const { timer } of starting.values()) clearTimeout(timer);
      starting.clear();
    },
  };
}
