import { realpathSync } from 'node:fs';
import { sharingVaultFiles } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import type { SshAccessTarget } from '../../../../desktop/src/main/ssh-access/sshAccessTargetCore.js';
import { SSH_ACCESS_IPC_CHANNEL } from '../../../../desktop/src/shared/sshAccess.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SessionRequestPorts, SessionRequestScope } from './helpAskRuntime.js';
import { createSshAccessOwner } from './sshAccessOwner.js';

export type CaptureLocalSshAccess = (
  request: HostIpcHandlerContext, scope: SessionRequestScope, authority: SessionRequestPorts,
) => ((raw: unknown) => Promise<unknown>) | null;

export function localSshAccess(profile: string, target: SshAccessTarget | null, available: () => boolean): CaptureLocalSshAccess {
  const device = target && { accessTarget: target };
  return (request, scope, authority) => {
    const lease = authority.admission();
    if (!device || !lease || !available() || realpathSync.native(profile) !== lease.profile) return null;
    return createSshAccessOwner({
      admission: authority.admission,
      holdGeneration: authority.holdGeneration,
      device: () => available() && realpathSync.native(profile) === lease.profile ? device : null,
    })(SSH_ACCESS_IPC_CHANNEL, request, scope);
  };
}

export function sshSettingsPublisher(profile: string, check?: () => void) {
  if (!check) return undefined;
  return (file: string, serialized: string) => sharingVaultFiles.publish(profile, file, serialized, check);
}
