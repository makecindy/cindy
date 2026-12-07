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

export function readBuddySetsResult(ownerId: string | null): BuddySetsReadResult {
  const result = readScopedSidebarOwnerStorage(BUDDY_SETS_KEY, ownerId);
  return {
    status: result.status,
    state: result.status === 'ready' ? parseBuddySets(result.value) : emptyBuddySets(),
  };
}

export function readBuddySets(ownerId: string | null): BuddySetsState {
  return readBuddySetsResult(ownerId).state;
}

export function writeBuddySets(ownerId: string | null, state: BuddySetsState): boolean {
  return writeSidebarOwnerStorage(
    BUDDY_SETS_KEY,
    ownerId,
    serializeBuddySets(normalizeBuddySets(state)),
  );
}
