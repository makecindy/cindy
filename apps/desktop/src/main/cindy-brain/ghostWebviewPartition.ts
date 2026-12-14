import { createHash } from 'node:crypto';
import { isValidPluginNamespace } from '@cindy/plugin-protocol';
import { GHOST_PARTITION_PREFIX, ghostInstallApprovalToken, parseGhostPartition, type GhostInstallApproval } from '../../shared/ghost.js';
import { installedGhostStoragePart, isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import { dataOwnerStorageKey, type ActiveAppSession } from '../appSessionState.js';

const GHOST_OWNER_PARTITION_PREFIX = `${GHOST_PARTITION_PREFIX}owner:`;

export interface ResolvedGhostWebviewPartition {
  ghostId: string;
  partition: string;
}

export function ownerScopedGhostPartition(
  ghostId: string,
  owner: Pick<ActiveAppSession, 'mode' | 'dataOwnerId'>,
  namespace?: string | null,
): string | null {
  if (!isPluginInstanceKey(ghostId) || owner.mode === 'signed-out' || !owner.dataOwnerId) return null;
  const scope = namespace === null ? ':root' : isValidPluginNamespace(namespace) ? `:ns:${namespace}` : '';
  return `${GHOST_OWNER_PARTITION_PREFIX}${owner.mode}:${dataOwnerStorageKey(owner.dataOwnerId)}:${ghostId}${scope}`;
}

export function ownerScopedGhostPartitionForInstalledGhost(
  ghost: { manifest: { id: string }; namespace?: string | null; approval?: GhostInstallApproval; dir?: string },
  owner: Pick<ActiveAppSession, 'mode' | 'dataOwnerId'> & Partial<Pick<ActiveAppSession, 'generation'>>,
): string | null {
  const partition = ownerScopedGhostPartition(
    installedGhostStoragePart(ghost),
    owner,
    ghost.namespace,
  );
  if (!partition || ghost.approval?.state !== 'approved') return partition;
  const receipt = createHash('sha256')
    .update(JSON.stringify([ghostInstallApprovalToken(ghost.approval), ghost.dir ?? null, owner.generation ?? null]))
    .digest('hex');
  return partition + ':receipt:' + receipt;
}

export function resolveGhostWebviewPartitionClaim(
  partitionClaim: unknown,
  activeOwner: Pick<ActiveAppSession, 'mode' | 'dataOwnerId'>,
): ResolvedGhostWebviewPartition | null {
  const ghostId = parseGhostPartition(partitionClaim);
  if (!ghostId) return null;
  const partition = ownerScopedGhostPartition(ghostId, activeOwner);
  return partition ? { ghostId, partition } : null;
}
