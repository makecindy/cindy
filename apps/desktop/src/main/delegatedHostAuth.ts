import type { AuthState } from './authManager.js';
import { isAppSessionBoundaryPending } from './appSessionState.js';
import type { MigrationScope } from './localDb/hostMigrationProgress.js';

let mirror: (AuthState & { realm?: string }) | null = null;
const listeners = new Set<() => void>();
export const delegatedHostAuth = {
  get state() { return mirror; },
  set state(value: typeof mirror) { mirror = value; for (const notify of listeners) notify(); },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export function readDelegatedMigrationScope(scope: MigrationScope): boolean {
  const { state } = delegatedHostAuth;
  return !isAppSessionBoundaryPending() && (!state || (!state.ownerBoundaryPending && state.isAuthenticated
    && state.dataOwnerId === scope.owner && state.ownerGeneration === scope.generation && state.realm === scope.realm));
}
