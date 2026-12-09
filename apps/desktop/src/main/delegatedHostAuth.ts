import type { AuthState } from './authManager.js';
import { isAppSessionBoundaryPending } from './appSessionState.js';
import type { MigrationScope } from './localDb/hostMigrationProgress.js';

export const delegatedHostAuth: { state: (AuthState & { realm?: string }) | null } = { state: null };

export function readDelegatedMigrationScope(scope: MigrationScope): boolean {
  const { state } = delegatedHostAuth;
  return !isAppSessionBoundaryPending() && (!state || (!state.ownerBoundaryPending && state.isAuthenticated
    && state.dataOwnerId === scope.owner && state.ownerGeneration === scope.generation && state.realm === scope.realm));
}
