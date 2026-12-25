import { companionCopyIsReadOnly, type CompanionCloudSnapshot } from '../../shared/companionCloud.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { companionHomes, type CompanionHomeRegistry } from './homes.js';

function shadowedIds(snapshot: CompanionCloudSnapshot): string {
  return JSON.stringify([...new Set([
    ...snapshot.demotedBotIds,
    ...snapshot.actors.map(actor => actor.externalId),
  ])].filter(id => companionCopyIsReadOnly(snapshot, id)).sort());
}

export function watchCompanionRemoteSessionProjection(
  homes: CompanionHomeRegistry = companionHomes,
  publish: (channel: string, payload: unknown) => void = tapWindowBroadcast,
): () => void {
  let previous = shadowedIds(homes.snapshot());
  return homes.onChange(snapshot => {
    const next = shadowedIds(snapshot);
    if (previous === next) return;
    previous = next;
    publish('local-db:sessions:created', {});
  });
}
