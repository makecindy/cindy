import type { SessionRuntimeProfile } from './sessionRuntimeControl.js';

type Reader = (sessionId: string) => Promise<{ effective: SessionRuntimeProfile; baselineIncomplete?: boolean; baselineError?: string } | null>;

let reader: Reader | null = null;

export function setScheduledSessionRuntimeProfileReader(next: Reader | null): void {
  reader = next;
}

export function readScheduledSessionRuntimeProfile(sessionId: string) {
  if (!reader) throw new Error('SCHEDULED_SESSION_RUNTIME_PROFILE_READER_UNAVAILABLE');
  return reader(sessionId);
}
