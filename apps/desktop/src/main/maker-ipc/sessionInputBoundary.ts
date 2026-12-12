type CaptureBoundary = (sessionId: string) => () => void;

let captureBoundary: CaptureBoundary | undefined;
const readyListeners = new Set<() => void>();

export function setSessionInputBoundaryCapture(capture: CaptureBoundary): () => void {
  const previous = captureBoundary;
  captureBoundary = capture;
  for (const listener of readyListeners) listener();
  return () => { if (captureBoundary === capture) captureBoundary = previous; };
}

export function onSessionInputBoundaryReady(listener: () => void): () => void {
  readyListeners.add(listener);
  return () => { readyListeners.delete(listener); };
}

export function captureSessionInputBoundary(sessionId: string): () => void {
  if (!captureBoundary) throw new Error('Session input boundary unavailable');
  return captureBoundary(sessionId);
}
