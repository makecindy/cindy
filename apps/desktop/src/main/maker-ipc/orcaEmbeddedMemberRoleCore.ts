import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { memberWriter, type MemberFence } from '../device-link/memberWriteFence.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';

export interface EmbeddedMemberRoleBoundary {
  memberAccess?: () => void;
  memberFence?: MemberFence;
}

export interface EmbeddedMemberRoleCallbacks {
  onWorkerCommitted: (sessionId: string) => void;
  onRoleChanged: (sessionId: string, role: 'lead' | 'worker', leadSessionId: string) => void;
}

export async function persistEmbeddedMemberRole(
  owner: CurrentDbClientSnapshot,
  sessionId: string,
  role: 'lead' | 'worker',
  check: () => void,
  committed: (result: { changed: boolean; lead: string }) => void,
): Promise<void> {
  const result = await owner.client.tx('orca.markMemberRole', { sessionId, role }, [], check);
  if (owner === getCurrentDbClientSnapshot()) committed(result);
  check();
}

export function createEmbeddedMemberRoleWriter(
  owner: CurrentDbClientSnapshot | null | undefined,
  assertLocalCurrent: () => void,
  boundary?: EmbeddedMemberRoleBoundary,
): {
  assertCurrent: () => void;
  persistIfMember: (
    sessionId: string,
    role: 'lead' | 'worker',
    callbacks: EmbeddedMemberRoleCallbacks,
  ) => Promise<void> | null;
} {
  const memberAccess = boundary?.memberAccess ?? getDeviceLinkInvokeContext()?.assertOrcaMemberAccess;
  const assertCurrent = () => {
    memberAccess?.();
    assertLocalCurrent();
    if (!owner || getCurrentDbClientSnapshot() !== owner) {
      throw new Error('[REMOTE_AGENT_EXPIRED] The task owner has changed.');
    }
  };
  return {
    assertCurrent,
    persistIfMember: (sessionId, role, callbacks) => {
      if (!memberAccess) return null;
      const activeFence = boundary?.memberFence ?? memberWriter.getStore();
      if (!activeFence) {
        return Promise.reject(new Error('[ACCESS_REVOKED] Member write fence unavailable'));
      }
      return memberWriter.run(activeFence, () => persistEmbeddedMemberRole(owner!, sessionId, role, assertCurrent, result => {
        if (role === 'worker') callbacks.onWorkerCommitted(sessionId);
        if (result.changed) callbacks.onRoleChanged(sessionId, role, result.lead);
      }));
    },
  };
}
