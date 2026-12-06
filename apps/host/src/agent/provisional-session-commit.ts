import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { commitProvisionalSession, type SessionDraftPorts } from '../../../desktop/src/main/localDb/sessionDraftLifecycle.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostTaskWriteAdmissionDeps {
  readOwnerStamp(): HostIpcOwnerStamp;
  isOwnerBoundaryPending(): boolean;
  profileHoldGeneration(): number;
  assertWritable(): void;
}

type TaskWriteCaller = { owner: HostIpcOwnerStamp; signal: AbortSignal };

export function captureHostTaskWriteAdmission(
  deps: HostTaskWriteAdmissionDeps,
  { owner, signal }: { owner: HostIpcOwnerStamp; signal?: AbortSignal } = { owner: deps.readOwnerStamp() },
): () => void {
  const holdGeneration = deps.profileHoldGeneration();
  return () => {
    signal?.throwIfAborted();
    if (deps.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, deps.readOwnerStamp())) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
    deps.assertWritable();
    if (holdGeneration !== deps.profileHoldGeneration()) {
      throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
    }
  };
}

/** Both explicit client commit routes share admission and serialize with sends. */
export function createHostProvisionalSessionCommit(deps: HostTaskWriteAdmissionDeps & { drafts: SessionDraftPorts }) {
  return async (id: string, caller?: TaskWriteCaller): Promise<{ committed: boolean }> => {
    const owner = caller?.owner ?? deps.readOwnerStamp();
    const assertAdmission = captureHostTaskWriteAdmission(deps, { owner, signal: caller?.signal });
    const database = getCurrentDbClientSnapshot();
    const assertCurrent = () => {
      assertAdmission();
      if (getCurrentDbClientSnapshot() !== database || (database && database.userId !== owner.dataOwnerId)) {
        throwIpcError('PRECONDITION_FAILED', 'The task database changed before the draft could be committed');
      }
    };
    assertCurrent();
    return withSendToSessionLock(id, async () => ({
      committed: await commitProvisionalSession(id, deps.drafts, assertCurrent),
    }));
  };
}
