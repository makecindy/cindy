export interface BindingActionTarget {
  deviceLinkDeviceId?: string | null;
  remoteHostId?: string | null;
}

/** An unavailable Host projection cannot authorize a local task mutation. */
export async function readBindingActionState(
  sessionId: string,
  session?: BindingActionTarget,
): Promise<'attached' | 'unbound' | 'unavailable'> {
  try {
    const { attached } = await window.electronAPI.binding.resolveSession(sessionId);
    if (attached === true) return 'attached';
    if (attached === false) return 'unbound';
  } catch {
    // A missing contract and a failed read both leave the local state unknown.
  }
  return window.electronAPI?.hostClientMode && !session?.deviceLinkDeviceId && !session?.remoteHostId
    ? 'unavailable'
    : 'unbound';
}
