import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

export interface HomeTaskFilterMetadata {
  ownedSharedSessions: ReadonlySet<string>;
}

type Owner = ReturnType<typeof getMobileAuthOwner>;
let published: { owner: Owner; surfaceId: string; metadata: HomeTaskFilterMetadata } | undefined;
const listeners = new Set<() => void>();

subscribeMobileAuthOwner(() => { published = undefined; });

export function publishHomeTaskFilterMetadata(
  owner: Owner,
  surfaceId: string,
  focused: boolean,
  metadata: HomeTaskFilterMetadata,
): void {
  if (!owner.accountId || !isMobileAuthOwnerCurrent(owner)) return;
  if (!focused && published?.surfaceId !== surfaceId) return;
  if (published?.surfaceId === surfaceId &&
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
