import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createHostSshPool } from '../../ssh/pool.js';
import type { SessionRequestPorts, SessionRequestScope } from './helpAskRuntime.js';
import { createSshDirectoryGrant, type SshDirectoryPorts } from './sshDirectoryGrant.js';
import { createSshDraftGrant } from './sshDraftGrant.js';

export const SSH_DRAFT_GIT_CHANNEL = 'git-context:get-for-ssh-draft' as const;

export const SSH_DIRECTORY_LEASE_CHANNELS = [
  'maker:remote-ssh:stat-remote-path',
  'maker:remote-ssh:list-remote-dir',
  'maker:remote-ssh:mkdir-p-remote',
] as const;

export type SshDirectoryLeaseChannel = (typeof SSH_DIRECTORY_LEASE_CHANNELS)[number];

export interface SshDirectoryLeasePorts extends SessionRequestPorts {
  pool(): ReturnType<typeof createHostSshPool> | null;
  selectRoot?: SshDirectoryPorts['selectRoot'];
}

function isSshDirectoryLeaseChannel(channel: string): channel is SshDirectoryLeaseChannel {
  return (SSH_DIRECTORY_LEASE_CHANNELS as readonly string[]).includes(channel);
}

function denyMissingSelector(): never {
  throwIpcError('PERMISSION_DENIED', 'Original window SSH directory selection port unavailable');
}

export function createSshDirectoryLeaseCore(ports: SshDirectoryLeasePorts) {
  const draftGrant = createSshDraftGrant({
    admission: ports.admission,
    holdGeneration: ports.holdGeneration,
    pool: ports.pool,
  });
  const directoryGrant = typeof ports.selectRoot === 'function'
    ? createSshDirectoryGrant({
        admission: ports.admission,
        holdGeneration: ports.holdGeneration,
        pool: ports.pool,
        selectRoot: ports.selectRoot,
      })
    : null;

  return {
    hasOriginalWindowRootSelector(): boolean {
      return directoryGrant !== null;
    },
    async selectDirectoryRoot(
      ctx: HostIpcHandlerContext,
      scope: SessionRequestScope,
      hostId: string,
    ): Promise<{ resolvedPath: string }> {
      if (!directoryGrant) denyMissingSelector();
      return directoryGrant.select(ctx, scope, hostId);
    },
    bindDirectoryOperation(
      channel: string,
      ctx: HostIpcHandlerContext,
      scope: SessionRequestScope,
    ): ((payload: unknown) => Promise<unknown>) | null {
      if (!isSshDirectoryLeaseChannel(channel)) return null;
      if (!directoryGrant) denyMissingSelector();
      return directoryGrant.bind(channel, ctx, scope);
    },
    bindDraftGit(
      channel: string,
      ctx: HostIpcHandlerContext,
      scope: SessionRequestScope,
    ) {
      if (channel !== SSH_DRAFT_GIT_CHANNEL) return null;
      return draftGrant(channel, ctx, scope);
    },
  };
}
