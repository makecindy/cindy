import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import {
  TurnChangeSetActionError,
  waitForTurnChangeSetSeal,
} from '../../../../desktop/src/main/turn-change-set/store.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { bindSessionHistoryRestore } from '../../assembly/session-history-restore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { holdError, type createHostWriteAdmission } from '../profile-hold.js';

export const TURN_CHANGE_SET_APPLY = 'maker:turn-change-set:apply';

interface LiveWorkspaceSession {
  readonly id: string;
  readonly workDir: string;
  readonly remoteHostId?: string | null;
  isTurnRunning(): boolean;
}

export interface SessionRestoreSources {
  readonly profile: string;
  readonly admission: (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null | undefined;
  readonly heldReason: ReturnType<typeof createHostWriteAdmission>['reason'];
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly getMaker: () => { listActiveSessions(): readonly LiveWorkspaceSession[] } | null;
  readonly isTurnPendingCompletion: (sessionId: string) => boolean;
  readonly hasBackgroundActivity: (sessionId: string) => boolean;
}

function boundedId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid ' + label);
  return value;
}

function physicalRoot(dir: string): string {
  try { return realpathSync.native(dir); } catch { return path.resolve(dir); }
}

function busy(): never {
  throw new TurnChangeSetActionError('busy', 'Wait for the current response to finish.');
}

function refusal(error: unknown): never {
  if (error instanceof TurnChangeSetActionError) {
    if (error.kind === 'not-found') throwIpcError('NOT_FOUND', error.message);
    if (error.kind === 'busy') throwIpcError('SESSION_RUNNING', error.message);
    if (error.kind === 'wrong-state') throwIpcError('PRECONDITION_FAILED', error.message);
    if (error.kind === 'git-missing') throwIpcError('TURN_CHANGE_GIT_UNAVAILABLE', error.message);
    if (error.kind === 'unsupported') throwIpcError('UNSUPPORTED_CAPABILITY', error.message);
    if (error.kind === 'conflict') throwIpcError('STALE_DIFF', error.message);
    if (isIpcError(error.cause)) throw error.cause;
    throwIpcError('INTERNAL', error.message);
  }
  if (isIpcError(error)) throw error;
  if (error instanceof AdmissionError) throwIpcError('PRECONDITION_FAILED', error.code);
  throwIpcError('INTERNAL', 'The recorded changes could not be applied.');
}

async function readWorkspace(sessionId: string) {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throwIpcError('PERMISSION_DENIED', 'No active account owns this request');
  const [row] = await snapshot.client.query<{ workingDir: string | null; remoteHostId: string | null }>(
    'SELECT working_dir AS workingDir, remote_host_id AS remoteHostId FROM sessions WHERE id = ? LIMIT 1', [sessionId]);
  if (!row) throwIpcError('NOT_FOUND', 'Task not found.');
  if (row.remoteHostId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote workspace restore is not available.');
  if (!row.workingDir) throwIpcError('PRECONDITION_FAILED', 'The task has no local workspace.');
  return { snapshot, root: physicalRoot(row.workingDir) };
}

export function bindSessionRestoreAuthority(sources: () => SessionRestoreSources) {
  async function apply(args: readonly unknown[], ctx: HostIpcHandlerContext) {
    const sessionId = boundedId(args[0], 'sessionId');
    const id = boundedId(args[1], 'turn change-set id');
    const action = args[2];
    if (action !== 'undo' && action !== 'reapply') throwIpcError('INVALID_PARAMS', 'Invalid turn change-set action');
    const owner = sources().readOwner();
    if (!owner?.dataOwnerId || owner.dataOwnerId !== ctx.owner.dataOwnerId || owner.ownerGeneration !== ctx.owner.ownerGeneration)
      throwIpcError('OWNER_CHANGED', 'Restore request belongs to an inactive account');
    const admission = sources().admission;
    const maker = sources().getMaker();
    if (!admission || !maker) throwIpcError('PRECONDITION_FAILED', 'Host restore writer is not ready');
    const hold = sources().holdGeneration();
    const assertRecipient = (delivery = false) => {
      ctx.signal.throwIfAborted();
      try {
        ctx.assertCallerAuthorized?.();
      } catch (error) {
        if (isIpcError(error)) throw error;
        throwIpcError('PERMISSION_DENIED', 'Caller authorization changed');
      }
      const now = sources().readOwner();
      if (now?.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration)
        throwIpcError('OWNER_CHANGED', 'Restore request belongs to an inactive account');
      if (sources().admission !== admission) throwIpcError('PRECONDITION_FAILED', 'Host restore writer changed');
      if (delivery && typeof admission.assertDeliveryCurrent === 'function') admission.assertDeliveryCurrent();
      else admission.assertCurrent();
    };
    const assertWriter = () => {
      assertRecipient();
      const held = sources().heldReason();
      if (held) throw holdError(held);
    };
    ctx.registerReplyCheck?.(() => {
      try { assertRecipient(true); return true; } catch { return false; }
    });
    try {
      assertWriter();
      const { snapshot, root } = await readWorkspace(sessionId);
      const assertExclusive = () => {
        if (sources().getMaker() !== maker) throwIpcError('PRECONDITION_FAILED', 'Host agent runtime changed');
        if (getCurrentDbClientSnapshot() !== snapshot) throwIpcError('OWNER_CHANGED', 'Restore request belongs to an inactive account');
        if (snapshot.client.withMemberDatabase) {
          const live = snapshot.client.withMemberDatabase(db => db.prepare(
            'SELECT working_dir AS workingDir, remote_host_id AS remoteHostId FROM sessions WHERE id = ? LIMIT 1',
          ).get(sessionId) as { workingDir: string | null; remoteHostId: string | null } | undefined);
          if (!live || live.remoteHostId || !live.workingDir || physicalRoot(live.workingDir) !== root)
            throwIpcError('PRECONDITION_FAILED', 'Session workspace binding changed');
        }
        if (sources().isTurnPendingCompletion(sessionId)) busy();
        for (const session of maker.listActiveSessions()) {
          if (session.remoteHostId || physicalRoot(session.workDir) !== root) continue;
          if (session.isTurnRunning() || sources().hasBackgroundActivity(session.id) || sources().isTurnPendingCompletion(session.id))
            busy();
        }
      };
      const assertEntry = () => {
        assertWriter();
        if (sources().holdGeneration() !== hold) throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
        assertExclusive();
      };
      assertEntry();
      await waitForTurnChangeSetSeal(sessionId);
      assertEntry();
      const restore = bindSessionHistoryRestore(sources().profile, admission, assertWriter);
      const result = await restore.applyRecorded(sessionId, id, action, assertExclusive);
      assertRecipient(true);
      return result;
    } catch (error) {
      if (ctx.signal.aborted) ctx.signal.throwIfAborted();
      refusal(error);
    }
  }
  return { handlers: { [TURN_CHANGE_SET_APPLY]: apply } };
}
