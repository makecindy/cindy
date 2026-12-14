import { DEFAULT_ORCA_WORKER_PERMISSION_MODE, type OrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { normalizeOrcaWorkerRole } from '@cindy/maker-shared/orca-team';

export const WORKER_PREFS_RENDERER_TIMEOUT_MS = 2_000;

export function readWorkerPermissionResetConfirmation(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as { kind?: unknown }).kind !== 'reset')
    throwIpcError('INVALID_PARAMS', 'Invalid Worker permission preference operation');
  return (raw as { confirmedFullAccess?: unknown }).confirmedFullAccess === true;
}

export function assertWorkerPermissionReset(
  confirmedFullAccess: boolean,
  override: OrcaWorkerPermissionMode | null,
): void {
  if (DEFAULT_ORCA_WORKER_PERMISSION_MODE === 'bypassPermissions' && !confirmedFullAccess && override !== 'bypassPermissions')
    throwIpcError('PERMISSION_DENIED', 'Full access confirmation required');
}

export function describeWorkerPermissionPreference(override: OrcaWorkerPermissionMode | null) {
  return { defaultMode: DEFAULT_ORCA_WORKER_PERMISSION_MODE, override, canSkipFullAccessConfirmation: true as const,
    followsLeadPermissionDefault: true as const, supportsRolePermissionReset: true as const };
}

export type WorkerPermissionResetResult = 'applied' | 'unconfirmed' | 'timed-out';

interface DesktopWorkerPermissionPreferenceDeps<TEvent> {
  assertCaller(event: TEvent): void;
  getActiveOwner(): DataOwnerPushStamp;
  isBoundaryPending(): boolean;
  readOverride(owner: DataOwnerPushStamp): OrcaWorkerPermissionMode | null | undefined;
  resetOverride(owner: DataOwnerPushStamp, confirmedFullAccess: boolean, role?: string): Promise<WorkerPermissionResetResult>;
}

export function createDesktopWorkerPermissionPreferenceHandler<TEvent>(deps: DesktopWorkerPermissionPreferenceDeps<TEvent>) {
  const readyWaiters = new Set<() => void>();
  const waitForMirror = () => new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timeout);
      readyWaiters.delete(finish);
      resolve();
    };
    const timeout = setTimeout(finish, WORKER_PREFS_RENDERER_TIMEOUT_MS);
    readyWaiters.add(finish);
  });

  return {
    mirrorUpdated() {
      for (const finish of readyWaiters) finish();
    },
    async handle(event: TEvent, raw: unknown) {
      const owner = deps.getActiveOwner();
      const assertCurrent = () => {
        deps.assertCaller(event);
        const active = deps.getActiveOwner();
        if (!owner.dataOwnerId || deps.isBoundaryPending() ||
          owner.dataOwnerId !== active.dataOwnerId || owner.ownerGeneration !== active.ownerGeneration) {
          throwIpcError('PRECONDITION_FAILED', 'Worker permission preference owner changed');
        }
      };
      assertCurrent();
      let override = deps.readOverride(owner);
      if (raw === undefined && override === undefined) {
        await waitForMirror();
        assertCurrent();
        override = deps.readOverride(owner);
      }
      if (override === undefined) throwIpcError('PRECONDITION_FAILED', 'Worker permission preference is not ready');
      if (raw === undefined) return describeWorkerPermissionPreference(override);

      const confirmedFullAccess = readWorkerPermissionResetConfirmation(raw);
      const requestedRole = (raw as { role?: unknown }).role;
      const role = typeof requestedRole === 'string' ? normalizeOrcaWorkerRole(requestedRole) : undefined;
      if (requestedRole !== undefined && !role?.ok) throwIpcError('INVALID_PARAMS', 'Invalid Worker role');
      assertWorkerPermissionReset(confirmedFullAccess, role?.ok ? null : override);
      const result = role?.ok
        ? await deps.resetOverride(owner, confirmedFullAccess, role.value)
        : await deps.resetOverride(owner, confirmedFullAccess);
      assertCurrent();
      if (result !== 'applied' && (role?.ok || result !== 'timed-out' || deps.readOverride(owner) !== null)) {
        throwIpcError('PRECONDITION_FAILED', 'Worker permission preference was not cleared');
      }
      return describeWorkerPermissionPreference(null);
    },
  };
}
