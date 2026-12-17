import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';

export interface DesktopCcPrefs {
  model: string;
  providerId?: string | null;
  effort: string;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
}

export interface ImTaskDefaultsSnapshot {
  owner: HostIpcOwnerStamp;
  prefs: DesktopCcPrefs;
}

export function readImTaskDefaultsSnapshot(value: unknown, owner: HostIpcOwnerStamp | null): ImTaskDefaultsSnapshot | undefined {
  if (!owner?.dataOwnerId || !value || typeof value !== 'object' || !('owner' in value)
    || !matchesHostIpcOwnerStamp(value.owner, owner) || !('prefs' in value)) return;
  const prefs = value.prefs;
  if (!prefs || typeof prefs !== 'object') return;
  const { model, providerId, effort, permissionMode, fastMode } = prefs as Partial<DesktopCcPrefs>;
  if (typeof model !== 'string' || model.length > 512 || typeof effort !== 'string' || !isSharedPermissionMode(permissionMode)
    || (typeof fastMode !== 'boolean' && fastMode !== 'ultrafast')
    || (providerId != null && (typeof providerId !== 'string' || providerId.length > 2048))) return;
  return { owner: { ...owner }, prefs: { model, effort, permissionMode, fastMode, providerId } };
}

export function createWindowImTaskDefaults(readOwner: () => HostIpcOwnerStamp | null) {
  let latest: ImTaskDefaultsSnapshot | undefined;
  return {
    receive(prefs: unknown, owner: unknown) {
      const snapshot = readImTaskDefaultsSnapshot({ prefs, owner }, readOwner());
      if (!snapshot) return;
      latest = snapshot;
    },
    read() { return readImTaskDefaultsSnapshot(latest, readOwner()); },
  };
}
