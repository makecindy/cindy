import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { AutoRunTiming } from '@cindy/maker-shared/live-task-priority';
import type { RemoteSessionScheduleInfo } from './sessionList';
import type { RemoteSession } from './types';

export interface HomeTaskFilterMetadata {
  ownedSharedSessions: ReadonlySet<string>;
  teammateKey?: (session: RemoteSession) => string | undefined;
  isGroupAssistant?: (session: RemoteSession) => boolean;
  isGroupChatDerived?: (session: RemoteSession) => boolean;
  scheduleIndex?: ReadonlyMap<string, RemoteSessionScheduleInfo>;
  autoRuns?: (session: RemoteSession) => readonly AutoRunTiming[] | undefined;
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
      published.metadata.ownedSharedSessions === metadata.ownedSharedSessions &&
      published.metadata.teammateKey === metadata.teammateKey &&
      published.metadata.isGroupAssistant === metadata.isGroupAssistant &&
      published.metadata.isGroupChatDerived === metadata.isGroupChatDerived &&
      published.metadata.scheduleIndex === metadata.scheduleIndex &&
      published.metadata.autoRuns === metadata.autoRuns) return;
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
