import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../device-link/broadcast-tap.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { memberWriter, type MemberFence } from '../device-link/memberWriteFence.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';

const log = createLogger('maker-ipc/orca-member-role');

export interface EmbeddedMemberRoleBoundary {
  memberAccess?: () => void;
  memberFence?: MemberFence;
  memberNotification?: { scope: DataOwnerBroadcastScope; current(): boolean };
}

export interface EmbeddedMemberRoleCallbacks {
  onWorkerCommitted: (sessionId: string) => void;
  onWorkerNotificationRefresh?: () => void;
  onRoleChanged: (
    sessionId: string,
    role: 'lead' | 'worker',
    leadSessionId: string,
    ownerScope: DataOwnerBroadcastScope,
  ) => void;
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
  const invokeContext = getDeviceLinkInvokeContext();
  const memberAccess = boundary?.memberAccess ?? invokeContext?.assertOrcaMemberAccess;
  const memberNotification = boundary?.memberNotification ?? invokeContext?.memberNotification;
  const ownerScope = memberAccess ? (memberNotification?.scope ?? captureDataOwnerBroadcastScope()) : undefined;
  const isOwnerScopeCurrent = () =>
    !!owner &&
    owner === getCurrentDbClientSnapshot() &&
    (memberNotification
      ? memberNotification.current()
      : ownerScope !== undefined && isDataOwnerBroadcastScopeCurrent(ownerScope));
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
        if (!isOwnerScopeCurrent()) return;
        if (role === 'worker') {
          callbacks.onWorkerCommitted(sessionId);
          if (callbacks.onWorkerNotificationRefresh) {
            try {
              callbacks.onWorkerNotificationRefresh();
            } catch (error) {
              log.warn('Agent Island Worker notification refresh failed after member role persistence', {
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        if (result.changed && isOwnerScopeCurrent()) {
          callbacks.onRoleChanged(sessionId, role, result.lead, ownerScope!);
        }
      }));
    },
  };
}
