// Chromium has one process-wide trace session. Electron's startRecording can
// resolve while somebody else is already recording, so callers need a shared lease.
let current: symbol | undefined;
export function chromiumTraceBusy(): boolean { return current !== undefined; }
export function acquireChromiumTrace(): (() => void) | null {
  if (current !== undefined) return null;
  const token = Symbol('chromium-trace-owner'); current = token;
  return () => { if (current === token) current = undefined; };
}
