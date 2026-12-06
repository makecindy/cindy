/**
 * Per-host registry for FileBodyView handles. Several sidebar file-browser bodies
 * can stay mounted while hidden, so a single global "last registered" handle
 * can belong to an inactive tab. Callers pass the host id that owns the switch.
 */

import type { FileBodyHandle } from '../FileBodyView';

const handles = new Map<string, FileBodyHandle>();

export function setActiveFileBodyHandle(hostId: string, handle: FileBodyHandle | null): void {
  if (handle) handles.set(hostId, handle);
  else handles.delete(hostId);
}

export function getActiveFileBodyHandle(hostId: string | null): FileBodyHandle | null {
  return hostId ? handles.get(hostId) ?? null : null;
}
