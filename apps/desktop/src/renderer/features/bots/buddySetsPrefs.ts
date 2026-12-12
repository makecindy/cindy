import {
  parseBuddySets,
  serializeBuddySets,
  normalizeBuddySets,
  emptyBuddySets,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';
import {
  readScopedSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
  type SidebarOwnerStorageReadStatus,
} from '@/lib/sidebarOwnerStorage';

const BUDDY_SETS_KEY = 'sidebar.buddySets.v1';

export interface BuddySetsReadResult {
  status: SidebarOwnerStorageReadStatus;
  state: BuddySetsState;
}

export function buddySetsStorageKey(ownerId: string): string {
  return sidebarOwnerStorageKey(BUDDY_SETS_KEY, ownerId);
}

function buddySetsStorageOwner(ownerId: string | null): string | null {
  const hostWeb = typeof window !== 'undefined'
    && (window as Window & { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ === true;
  return hostWeb ? null : ownerId;
}

export function readBuddySetsResult(ownerId: string | null): BuddySetsReadResult {
  const result = readScopedSidebarOwnerStorage(BUDDY_SETS_KEY, buddySetsStorageOwner(ownerId));
  return {
    status: result.status,
    state: result.status === 'ready' ? parseBuddySets(result.value) : emptyBuddySets(),
  };
}

export function readBuddySets(ownerId: string | null): BuddySetsState {
  return readBuddySetsResult(ownerId).state;
}

export function writeBuddySets(ownerId: string | null, state: BuddySetsState): boolean {
  const storageOwner = buddySetsStorageOwner(ownerId);
  if (!storageOwner) return false;
  return writeSidebarOwnerStorage(
    BUDDY_SETS_KEY,
    storageOwner,
    serializeBuddySets(normalizeBuddySets(state)),
  );
}
