type IsInteractionRemoved = (kind: 'permission' | 'question', requestId: string) => boolean;
type ApplyRemovals = (isRemoved: IsInteractionRemoved) => void;
type RemovalScope = 'requests' | 'deleted-session';
type CaptureRemovals = (sessionId: string, deviceId: string, scope: RemovalScope) => ApplyRemovals | undefined;

const listeners = new Set<CaptureRemovals>();

export function subscribeRemoteInteractionRemovals(listener: CaptureRemovals): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function captureRemoteInteractionRemovals(sessionId: string, deviceId: string, scope: RemovalScope = 'requests'): ApplyRemovals | undefined {
  const callbacks = [...listeners].flatMap((listener) => {
    const callback = listener(sessionId, deviceId, scope);
    return callback ? [callback] : [];
  });
  if (callbacks.length === 0) return undefined;
  return (isRemoved) => {
    for (const apply of callbacks) apply(isRemoved);
  };
}
