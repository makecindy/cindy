import path from 'node:path';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { ownerScopedPath } from '../dataOwnerPath';
import { assertWorkspaceMovesIdle, withIdleWorkspaceMoves } from '../workspace-migration/service';
import { readDbSlimmingRequest } from './maintenanceStore';

function databaseOwner(file: string) {
  const database = path.basename(file);
  const prefix = BRAND_IDENTITY.dbFilePrefix + '-';
  const ownerId = database.slice(prefix.length, -3);
  if (!database.startsWith(prefix) || !database.endsWith('.db') || !/^[a-zA-Z0-9_-]+$/.test(ownerId)) {
    throw new Error('BETA_RECOVERY_INVALID_OWNER');
  }
  return ownerId;
}

export function betaOwnerRoot(file: string) {
  return ownerScopedPath(path.dirname(file), databaseOwner(file));
}

export function assertNoBetaSlimming(file: string) {
  if (readDbSlimmingRequest(path.dirname(file), false)?.ownerId === databaseOwner(file)) {
    throw new Error('BETA_RECOVERY_MAINTENANCE_BUSY');
  }
  return betaOwnerRoot(file);
}

export async function assertBetaMaintenanceIdle(file: string) {
  await assertWorkspaceMovesIdle(assertNoBetaSlimming(file));
}

export async function withBetaMaintenance<T>(file: string, work: () => Promise<T>) {
  const owner = assertNoBetaSlimming(file);
  return withIdleWorkspaceMoves(owner, async () => {
    assertNoBetaSlimming(file);
    return work();
  });
}
