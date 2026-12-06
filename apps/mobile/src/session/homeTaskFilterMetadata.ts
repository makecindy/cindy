import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { RemoteSessionScheduleInfo } from './sessionList';

export interface HomeTaskFilterMetadata {
  scheduleIndex: ReadonlyMap<string, Pick<RemoteSessionScheduleInfo, 'hasActiveFollowUp' | 'latestRunAt'>>;
  ownedSharedSessions: ReadonlySet<string>;
}

type Owner = ReturnType<typeof getMobileAuthOwner>;
let published: { owner: Owner; surfaceId: string; metadata: HomeTaskFilterMetadata } | undefined;
const listeners = new Set<() => void>();

// Home still owns loading and freshness. This hands its existing immutable references
// to the iOS Live Activity without starting a second poller or persisting any data.
subscribeMobileAuthOwner(() => { published = undefined; });

export function publishHomeTaskFilterMetadata(
  owner: Owner,
  surfaceId: string,
  focused: boolean,
  metadata: HomeTaskFilterMetadata,
): void {
  if (!owner.accountId || !isMobileAuthOwnerCurrent(owner)) return;
  // Keep the last visible surface authoritative when the user opens a task.
  if (!focused && published?.surfaceId !== surfaceId) return;
  if (published?.surfaceId === surfaceId &&
      published.metadata.scheduleIndex === metadata.scheduleIndex &&
      published.metadata.ownedSharedSessions === metadata.ownedSharedSessions) return;
  published = { owner, surfaceId, metadata };
  for (const listener of listeners) listener();
}

export function readHomeTaskFilterMetadata(accountId: string): HomeTaskFilterMetadata | undefined {
  return published?.owner.accountId === accountId && isMobileAuthOwnerCurrent(published.owner)
    ? published.metadata
    : undefined;
}

export function subscribeHomeTaskFilterMetadata(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
