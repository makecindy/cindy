type DesktopComposerDraftLifecycleClearer = (
  sessionKey: string,
  reason: 'sent' | 'deleted',
  opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
) => Promise<unknown>;

let lifecycleClearer: DesktopComposerDraftLifecycleClearer | null = null;

export function setDesktopComposerDraftLifecycleClearer(
  clearer: DesktopComposerDraftLifecycleClearer | null,
): void {
  lifecycleClearer = clearer;
}

export function clearDesktopComposerDraftForLifecycle(
  sessionKey: string,
  reason: 'sent' | 'deleted',
  opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
): Promise<unknown> {
  if (!lifecycleClearer) return Promise.resolve(null);
  return lifecycleClearer(sessionKey, reason, opts);
}
