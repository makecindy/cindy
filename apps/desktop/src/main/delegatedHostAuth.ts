import type { AuthState } from './authManager.js';
import { isAppSessionBoundaryPending } from './appSessionState.js';
import type { MigrationScope } from './localDb/hostMigrationProgress.js';

type HostAuthState = AuthState & { realm?: string; owner?: string | null; ok?: boolean };
let mirror: HostAuthState | null = null;
const openingRefreshes = new WeakMap<HostAuthState, string>();
const listeners = new Set<() => void>();
export const delegatedHostAuth = {
  get state() { return mirror; },
  set state(value: typeof mirror) { mirror = value; for (const notify of listeners) notify(); },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export function recordDelegatedMigrationRefresh(state: HostAuthState, instanceId?: string): AuthState {
  if (instanceId && typeof state.ok === 'boolean' && !state.hostUnavailable && !state.credentialStoreUnavailable
    && state.isAuthenticated === false && state.owner === null
    && state.dataOwnerId === null && (!mirror || openingRefreshes.get(mirror) === instanceId)) {
    openingRefreshes.set(state, instanceId);
  }
  return state;
}

export function readDelegatedMigrationScope(scope: MigrationScope, instanceId?: string): boolean | 'opening' {
  const { state } = delegatedHostAuth;
  if (isAppSessionBoundaryPending()) return false;
  if (!state) return true;
  if (state.ownerBoundaryPending || state.ownerGeneration !== scope.generation || state.realm !== scope.realm) return false;
  if (state.isAuthenticated) return state.dataOwnerId === scope.owner;
  return instanceId && openingRefreshes.get(state) === instanceId ? 'opening' : false;
}
