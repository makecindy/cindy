import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { isProvisionalSession } from '../../../desktop/src/main/localDb/provisionalSessions.js';
import {
  commitProvisionalSession, discardProvisionalSessionRow, type SessionDraftPorts,
} from '../../../desktop/src/main/localDb/sessionDraftLifecycle.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostTaskWriteAdmissionDeps {
  readOwnerStamp(): HostIpcOwnerStamp;
  isOwnerBoundaryPending(): boolean;
  profileHoldGeneration(): number;
  assertWritable(): void;
}

type TaskWriteCaller = { owner: HostIpcOwnerStamp; signal: AbortSignal };

export function assertHostTaskOwner(deps: HostTaskWriteAdmissionDeps, owner: HostIpcOwnerStamp): void {
  if (deps.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, deps.readOwnerStamp())) {
    throwIpcError('OWNER_CHANGED', 'Active account changed');
  }
}

export function captureHostTaskWriteAdmission(
  deps: HostTaskWriteAdmissionDeps,
  { owner, signal }: { owner: HostIpcOwnerStamp; signal?: AbortSignal } = { owner: deps.readOwnerStamp() },
): () => void {
  const holdGeneration = deps.profileHoldGeneration();
  return () => {
    signal?.throwIfAborted();
    assertHostTaskOwner(deps, owner);
    deps.assertWritable();
    if (holdGeneration !== deps.profileHoldGeneration()) {
      throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
    }
  };
}

function captureDraftWrite(deps: HostTaskWriteAdmissionDeps, caller: TaskWriteCaller | undefined, action: string) {
  const owner = caller?.owner ?? deps.readOwnerStamp();
  const assertAdmission = captureHostTaskWriteAdmission(deps, { owner, signal: caller?.signal });
  const database = getCurrentDbClientSnapshot();
  return () => {
    assertAdmission();
    if (getCurrentDbClientSnapshot() !== database || (database && database.userId !== owner.dataOwnerId)) {
      throwIpcError('PRECONDITION_FAILED', `The task database changed before the draft could be ${action}`);
    }
  };
}

export function createHostProvisionalSessionCommit(deps: HostTaskWriteAdmissionDeps & { drafts: SessionDraftPorts }) {
  return async (id: string, caller?: TaskWriteCaller): Promise<{ committed: boolean }> => {
    const assertCurrent = captureDraftWrite(deps, caller, 'committed');
    assertCurrent();
    return withSendToSessionLock(id, async () => ({
      committed: await commitProvisionalSession(id, deps.drafts, assertCurrent),
    }));
  };
}

export interface HostProvisionalDiscardDeps extends HostTaskWriteAdmissionDeps {
  readonly drafts: SessionDraftPorts;
  readonly isBusy: (id: string) => boolean;
  readonly getLiveSession: (id: string) => { isTurnRunning(): boolean; closeIfIdle(): Promise<boolean> } | null | undefined;
  readonly forgetRuntimeIntent: (id: string) => void;
  readonly suspendInput: <T>(id: string, work: () => Promise<T>, admit: () => boolean) => Promise<T | undefined>;
}

export function createHostProvisionalSessionDiscard(deps: HostProvisionalDiscardDeps) {
  return async (id: string, caller?: TaskWriteCaller): Promise<{ discarded: boolean; remaining: boolean }> => {
    const assertCurrent = captureDraftWrite(deps, caller, 'discarded');
    assertCurrent();
    if (!isProvisionalSession(id)) return { discarded: false, remaining: false };
    const discarded = await withSendToSessionLock(id, async () => {
      assertCurrent();
      if (!isProvisionalSession(id)) return false;
      const live = deps.getLiveSession(id);
      if (deps.isBusy(id) || live?.isTurnRunning()) return false;
      if (live) await live.closeIfIdle();
      const removed = await deps.suspendInput(id, async () => {
        const deleted = await discardProvisionalSessionRow(id, deps.drafts);
        if (deleted) deps.forgetRuntimeIntent(id);
        return deleted;
      }, () => {
        assertCurrent();
        return isProvisionalSession(id) && !deps.isBusy(id) && !deps.getLiveSession(id);
      });
      return removed === true;
    });
    return { discarded, remaining: !discarded && isProvisionalSession(id) };
  };
}
