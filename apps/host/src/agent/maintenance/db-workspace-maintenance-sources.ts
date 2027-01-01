import { eq } from 'drizzle-orm';
import { botProfiles } from '../../../../desktop/src/main/localDb/schema.js';
import type { CompanionHomeRegistry } from '../../../../desktop/src/main/companion-cloud/homes.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { assertMaintenanceDelivery, createMaintenanceScope, createMaintenanceResultReader, createWorkspaceProgressReader, createWorkspaceStatusReader } from '../../assembly/maintenance-import-stage5.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

export function captureMaintenanceRequest(
  profileDir: string, lease: Pick<AdmissionLease, 'profile' | 'assertCurrent'> & { assertDeliveryCurrent?(): void },
  authority: HostTaskWriteAdmissionDeps, request: HostIpcHandlerContext,
) {
  const owner = { ...request.owner };
  const database = getCurrentDbClientSnapshot();
  const authorize = request.assertCallerAuthorized;
  const registerReplyCheck = request.registerReplyCheck;
  if (!owner.dataOwnerId || request.caller !== 'local' || !authorize || !registerReplyCheck || lease.profile !== profileDir ||
      (database && database.userId !== owner.dataOwnerId))
    throwIpcError('PRECONDITION_FAILED', 'Original maintenance context unavailable');
  const checkWrite = captureHostTaskWriteAdmission(authority, { owner, signal: request.signal });
  const checkContext = () => {
    request.signal.throwIfAborted();
    authorize();
    assertHostTaskOwner(authority, owner);
    if (getCurrentDbClientSnapshot() !== database)
      throwIpcError('PRECONDITION_FAILED', 'Maintenance database changed');
  };
  const deliver = () => { checkContext(); assertMaintenanceDelivery(lease); };
  const scope = createMaintenanceScope({ assertCurrent() { checkContext(); lease.assertCurrent(); checkWrite(); } }, () => {
    if (request.signal.aborted) throwIpcError('RESULT_UNKNOWN', 'Maintenance completed after the caller disconnected');
    deliver();
  });
  registerReplyCheck(() => {
    try { scope.signal.throwIfAborted(); deliver(); return true; } catch { return false; }
  });
  const ownerRoot = ownerScopedPath(profileDir, owner.dataOwnerId);
  return { scope, database, profileDir, ownerRoot, ownerId: owner.dataOwnerId, request, registerReplyCheck };
}

export function captureDbWorkspaceMaintenance(...args: Parameters<typeof captureMaintenanceRequest>) {
  const { scope, database, profileDir, ownerRoot, ownerId, request, registerReplyCheck } = captureMaintenanceRequest(...args);
  return {
    scope,
    lastResult: createMaintenanceResultReader(scope, ownerId, profileDir),
    startupProgress: createWorkspaceProgressReader(scope, ownerRoot),
    async status(
      botId: unknown,
      homes: () => CompanionHomeRegistry | null,
      canSchedule: () => boolean = () => false,
    ) {
      const registrar = homes();
      if (!database || !registrar) throwIpcError('PRECONDITION_FAILED', 'Buddy directory unavailable');
      const owner = { ownerId, ownerRoot, scopeKey: String(request.owner.ownerGeneration) };
      const read = createWorkspaceStatusReader(scope, {
        captureOwner: () => owner, isOwnerCurrent: captured => captured === owner && homes() === registrar,
        canSchedule,
        async assertLocalBuddy(id) {
          const [row] = await database.client.drizzle.select({ status: botProfiles.status }).from(botProfiles)
            .where(eq(botProfiles.id, id)).limit(1);
          scope.check();
          const local = () => homes() === registrar && !registrar.isShadowed(id) && registrar.isHomeHere(id);
          if (!row || row.status === 'deleting') throwIpcError('NOT_FOUND', 'BUDDY_NOT_FOUND');
          if (!local()) throwIpcError('PRECONDITION_FAILED', 'BUDDY_WORKSPACE_IS_ON_ANOTHER_COMPUTER');
          registerReplyCheck(local);
        },
      });
      if (!read) throwIpcError('PRECONDITION_FAILED', 'Maintenance owner unavailable');
      const result = await read(botId);
      if (homes() !== registrar || registrar.isShadowed(result.botId) || !registrar.isHomeHere(result.botId))
        throwIpcError('PRECONDITION_FAILED', 'Buddy home changed');
      return result;
    },
  };
}
