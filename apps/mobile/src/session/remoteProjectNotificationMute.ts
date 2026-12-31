import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import {
  applyRemoteProjectAliases,
  nextRemoteProjectAliasesWriteSequence,
  refreshRemoteProjectAliases,
  remoteProjectAliasesSnapshot,
} from './remoteProjectAliases';

export type RemoteProjectInvoke = (
  deviceId: string,
  channel: string,
  args: unknown[],
) => Promise<unknown>;

export async function setRemoteProjectNotificationsMuted(
  invoke: RemoteProjectInvoke,
  input: { deviceId: string; hostKey: string; nextMuted: boolean },
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  const snapshot = remoteProjectAliasesSnapshot().get(input.deviceId);
  if (!snapshot?.ownerStamp) return false;
  try {
    const writeSequence = nextRemoteProjectAliasesWriteSequence();
    const result = await invoke(input.deviceId, PROJECT_SETTINGS_SET_CHANNEL, [
      {
        projectKey: input.hostKey,
        field: 'notificationsMuted',
        value: input.nextMuted,
        ...snapshot.ownerStamp,
      },
    ]);
    if (!isMobileAuthOwnerCurrent(owner)) return true;
    const isCurrent = () => isMobileAuthOwnerCurrent(owner);
    const readAliases = () => invoke(input.deviceId, PROJECT_ALIASES_GET_CHANNEL, []);
    const status = applyRemoteProjectAliases(input.deviceId, result, isCurrent, writeSequence);
    if (status === 'refresh') {
      await refreshRemoteProjectAliases(input.deviceId, readAliases, isCurrent, true);
    } else if (status === 'applied') {
      void refreshRemoteProjectAliases(input.deviceId, readAliases, isCurrent, true);
    }
    return true;
  } catch {
    return !isMobileAuthOwnerCurrent(owner);
  }
}
