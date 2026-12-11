import type { AppSessionMode } from './appSessionState.js';

interface MigrationAuthState {
  mode: AppSessionMode;
  dataOwnerId: string | null;
  user: { id: string } | null;
}

interface DataOwnerState {
  dataOwnerId: string | null;
}

export function isLocalDbOwnerCurrent(
  state: DataOwnerState,
  requestedOwnerId: string,
  boundaryPending: boolean,
): boolean {
  return !boundaryPending && state.dataOwnerId === requestedOwnerId;
}

export function legacyMigrationOwner(
  state: MigrationAuthState,
  requestedOwnerId: string,
): string | null {
  if (state.dataOwnerId !== requestedOwnerId) {
    throw new Error('local database owner does not match the active app session');
  }
  if (state.mode !== 'cloud') return null;
  if (!state.user || state.user.id !== requestedOwnerId) {
    throw new Error('cloud database owner does not match the authenticated membership');
  }
  return state.user.id;
}
