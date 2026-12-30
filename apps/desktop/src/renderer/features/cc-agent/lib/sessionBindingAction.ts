export interface BindingActionTarget {
  deviceLinkDeviceId?: string | null;
}

async function readAttached(sessionId: string, session?: BindingActionTarget): Promise<boolean | undefined> {
  if (window.electronAPI.hostConnection?.client === 'browser' && !session?.deviceLinkDeviceId) {
    return (await window.electronAPI.localDb.sessions.get(sessionId)).imAttached;
  }
  return (await window.electronAPI.binding.resolveSession(sessionId)).attached;
}

export async function readBindingActionState(
  sessionId: string,
  session?: BindingActionTarget,
): Promise<'attached' | 'unbound' | 'unavailable'> {
  try {
    const attached = await readAttached(sessionId, session);
    if (attached === true) return 'attached';
    if (attached === false) return 'unbound';
  } catch {
  }
  return window.electronAPI?.hostClientMode && !session?.deviceLinkDeviceId
    ? 'unavailable'
    : 'unbound';
}
