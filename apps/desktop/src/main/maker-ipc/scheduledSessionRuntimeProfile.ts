import type { SessionRuntimeProfile } from './sessionRuntimeControl.js';

type Reader = (sessionId: string) => Promise<{ effective: SessionRuntimeProfile } | null>;

let reader: Reader | null = null;

export function setScheduledSessionRuntimeProfileReader(next: Reader | null): void {
  reader = next;
}

export function readScheduledSessionRuntimeProfile(sessionId: string) {
  return reader?.(sessionId) ?? Promise.resolve(null);
}
