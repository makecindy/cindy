import { isDeepStrictEqual } from 'node:util';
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

export function readDelegatedAccountDevice(): { realm: 'cn' | 'global'; membership: string; authDevice: string } | null {
  if (!mirror?.isAuthenticated || mirror.ownerBoundaryPending || !mirror.user?.id || !mirror.deviceId) return null;
  const { realm } = mirror;
  return realm === 'cn' || realm === 'global'
    ? { realm, membership: mirror.user.id, authDevice: mirror.deviceId }
    : null;
}

function withoutHostAuthEnvelope(state: HostAuthState | null) {
  if (!state) return null;
  const copy: Record<string, unknown> = { ...state };
  if (typeof copy.ok === 'boolean') delete copy.ok;
  if (copy.type === 'auth_changed') {
    delete copy.type;
    if (typeof copy.seq === 'number') delete copy.seq;
  }
  return copy;
}

export function isRepeatedSignedOutAttachment(auth: AuthState, previousInstance?: string, instance?: string) {
  return !!instance && previousInstance === instance && auth.mode === 'signed-out' && auth.dataOwnerId === null &&
    !auth.ownerBoundaryPending && !isAppSessionBoundaryPending() &&
    isDeepStrictEqual(withoutHostAuthEnvelope(auth as HostAuthState), withoutHostAuthEnvelope(delegatedHostAuth.state));
}

export function shouldResetMigrationAttachment(input: {
  status: 'connected' | 'disconnected';
  pinnedInstanceId?: string;
  currentInstanceId?: string;
  nextInstanceId?: string;
}): boolean {
  if (input.status === 'disconnected') return !input.pinnedInstanceId;
  return input.currentInstanceId !== undefined && input.currentInstanceId !== input.nextInstanceId;
}

export async function refreshDelegatedMigrationAuth(client: HostClient, readAttachment: () => HostClient | undefined, attachment: AbortSignal): Promise<AuthState> {
  const attached = client.instanceId ? undefined : readAttachment();
  const startupClient = attached?.instanceId ? attached : undefined;
  const state = await (startupClient ?? client).request('/api/auth/refresh', {}, attachment) as HostAuthState;
  return recordDelegatedMigrationRefresh(state, attachment, client.instanceId ??
    (startupClient && readAttachment() === startupClient ? startupClient.instanceId : undefined));
}

export function bindDelegatedMigrationAttachmentAuth(state: AuthState, client: HostClient,
  readAttachment: () => HostClient | undefined, attachment: AbortSignal): AuthState {
  if (!client.instanceId || attachment.aborted || readAttachment() !== client) return state;
  return recordDelegatedMigrationScope(state as HostAuthState, attachment, client.instanceId);
}

function recordDelegatedMigrationRefresh(state: HostAuthState, attachment: AbortSignal, instanceId?: string): AuthState {
  return state.ok === true ? recordDelegatedMigrationScope(state, attachment, instanceId) : state;
}

function recordDelegatedMigrationScope(state: HostAuthState, attachment: AbortSignal, instanceId?: string): AuthState {
  if (instanceId && !attachment.aborted && state.ok !== false && !state.hostUnavailable && !state.credentialStoreUnavailable
    && !state.ownerBoundaryPending && state.isAuthenticated === false && state.owner === null && state.dataOwnerId === null) {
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
  const attachment = openingAttachments.get(state);
  return instanceId && openingRefreshes.get(state) === instanceId && attachment && !attachment.aborted ? attachment : false;
}

export function readDelegatedWorkspaceMigrationScope(
  scope: { owner: string; generation: number; realm: string | null },
  instanceId?: string,
): boolean | AbortSignal {
  const { state } = delegatedHostAuth;
  if (isAppSessionBoundaryPending()) return false;
  if (!state) return true;
  if (state.ownerBoundaryPending || state.ownerGeneration !== scope.generation) return false;
  if (scope.realm === null) {
    if (state.mode === 'local' && state.canEnterApp) return state.dataOwnerId === scope.owner;
    if (state.realm !== null) return false;
  } else {
    if (state.realm !== scope.realm) return false;
    if (state.isAuthenticated) return state.dataOwnerId === scope.owner;
  }
  const attachment = openingAttachments.get(state);
  return instanceId && openingRefreshes.get(state) === instanceId && attachment && !attachment.aborted ? attachment : false;
}
