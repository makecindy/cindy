import type { AuthState } from './authManager.js';
import type { HostClient } from './host-delegation.js';
import { isAppSessionBoundaryPending } from './appSessionState.js';
import type { MigrationScope } from './localDb/hostMigrationProgress.js';

type HostAuthState = AuthState & { realm?: string; owner?: string | null; ok?: boolean };
let mirror: HostAuthState | null = null;
const openingRefreshes = new WeakMap<HostAuthState, string>();
const openingAttachments = new WeakMap<HostAuthState, AbortSignal>();
const listeners = new Set<() => void>();
export const delegatedHostAuth = {
  get state() { return mirror; },
  set state(value: typeof mirror) { mirror = value; for (const notify of listeners) notify(); },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export async function refreshDelegatedMigrationAuth(client: HostClient, readAttachment: () => HostClient | undefined, attachment: AbortSignal): Promise<AuthState> {
  const attached = client.instanceId ? undefined : readAttachment();
  const startupClient = attached?.instanceId && (!mirror || openingRefreshes.get(mirror) === attached.instanceId) ? attached : undefined;
  const state = await (startupClient ?? client).request('/api/auth/refresh', {}) as HostAuthState;
  return recordDelegatedMigrationRefresh(state, attachment, client.instanceId ??
    (startupClient && readAttachment() === startupClient ? startupClient.instanceId : undefined));
}

function recordDelegatedMigrationRefresh(state: HostAuthState, attachment: AbortSignal, instanceId?: string): AuthState {
  if (instanceId && typeof state.ok === 'boolean' && !state.hostUnavailable && !state.credentialStoreUnavailable
    && state.isAuthenticated === false && state.owner === null
    && state.dataOwnerId === null && (!mirror || openingRefreshes.get(mirror) === instanceId)) {
    openingRefreshes.set(state, instanceId);
    openingAttachments.set(state, attachment);
  }
  return state;
}

export function readDelegatedMigrationScope(scope: MigrationScope, instanceId?: string): boolean | AbortSignal {
  const { state } = delegatedHostAuth;
  if (isAppSessionBoundaryPending()) return false;
  if (!state) return true;
  if (state.ownerBoundaryPending || state.ownerGeneration !== scope.generation || state.realm !== scope.realm) return false;
  if (state.isAuthenticated) return state.dataOwnerId === scope.owner;
  if (instanceId && state.mode === 'signed-out' && state.user === null && state.dataOwnerId === null
    && (state.owner === null || state.owner === scope.owner) && !state.credentialStoreUnavailable
    && !state.hostUnavailable && state.ok !== false) return true;
  return instanceId && openingRefreshes.get(state) === instanceId ? openingAttachments.get(state) ?? false : false;
}
