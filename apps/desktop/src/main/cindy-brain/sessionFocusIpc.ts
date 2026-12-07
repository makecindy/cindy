import type { IpcMainEvent, WebContents } from 'electron';

export const GHOST_SESSION_FOCUSED = 'ghosts:session-focused';

export function registerEmbeddedGhostSessionFocus(input: {
  hostOwnsFocus: boolean;
  on: (channel: string, listener: (event: IpcMainEvent, sessionId: unknown) => void) => void;
  admit: (event: IpcMainEvent, channel: string) => boolean;
  record: (sender: WebContents, sessionId: unknown) => string | null;
  dispatch: (sessionId: string | null) => void;
}): void {
  if (input.hostOwnsFocus) return;
  input.on(GHOST_SESSION_FOCUSED, (event, sessionId) => {
    if (!input.admit(event, GHOST_SESSION_FOCUSED)) return;
    // Same-id reports may retry a transient primary-session resolution failure.
    input.dispatch(input.record(event.sender, sessionId));
  });
}
