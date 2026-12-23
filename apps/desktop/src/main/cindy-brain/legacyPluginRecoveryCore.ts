import type { ActiveAppSession } from '../appSessionState.js';
import type { GhostManager } from './GhostManager.js';
import { acknowledgeRecoveredLegacyGhosts, type OwnerNamespaceMigrationResult, getLegacyGhostRecoveryStatus, listLegacyGhostTombstoneRoots } from '../ownerNamespaceMigration.js';
import { listEligibleBuiltinCommands, readBuiltinTombstones, type BuiltinProvisionerLogger, type ProvisionIdentity } from './builtinGhostProvisioner.js';

export function readPluginRecoveryStatus(
  session: { mode: ActiveAppSession['mode']; dataOwnerId: string | null; user: { id: string } | null },
  profile: string, boundaryPending: boolean, seedRoots: string[], identity: ProvisionIdentity | null,
  packaged: boolean, log: BuiltinProvisionerLogger, readOnly: boolean,
) {
  const ownerId = session.dataOwnerId;
  const tombstones = ownerId === null ? [] : listLegacyGhostTombstoneRoots(ownerId, profile);
  const excluded = new Set(tombstones.flatMap(root => {
    try { return readBuiltinTombstones(root); }
    catch (err) {
      log.warn('legacy builtin tombstone root unreadable during recovery status; treated as empty', {
        root, error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }));
  const reservedCommands = new Set(listEligibleBuiltinCommands(seedRoots, identity, excluded, log));
  return getLegacyGhostRecoveryStatus(session, profile, boundaryPending, { reservedCommands, readOnly, rejectReservedIds: packaged });
}

export async function settleRecoveredPlugins(owner: string, result: OwnerNamespaceMigrationResult, manager: GhostManager,
  deps?: Parameters<typeof acknowledgeRecoveredLegacyGhosts>[2], assertCurrent?: () => void) {
  const ids = result.recoveredIds ?? [];
  if (!ids.length) return;
  const backfill = await manager.backfillRecoveredLegacyGhosts(ids, {
    includePending: true, expectedApprovalProjectionSha256ById: result.recoveredApprovalProjectionSha256ById ?? {},
    assertCurrent,
  });
  assertCurrent?.();
  const blocked = new Set([...backfill.failed, ...(backfill.pending ?? [])]);
  await acknowledgeRecoveredLegacyGhosts(owner, ids.filter(id => !blocked.has(id)), deps);
}
