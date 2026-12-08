export interface BindingActionTarget {
  deviceLinkDeviceId?: string | null;
}

export async function readBindingActionState(
  sessionId: string,
  session?: BindingActionTarget,
): Promise<'attached' | 'unbound' | 'unavailable'> {
  try {
    const { attached } = await window.electronAPI.binding.resolveSession(sessionId);
    if (attached === true) return 'attached';
    if (attached === false) return 'unbound';
  } catch {
  }
  return window.electronAPI?.hostClientMode && !session?.deviceLinkDeviceId
    ? 'unavailable'
    : 'unbound';
}
