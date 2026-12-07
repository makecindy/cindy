/**
 * Renderer mirror of where each companion runs (docs/product-rules/cloud-companions.md).
 * Main owns the truth; this keeps the latest snapshot, re-reads on owner change and
 * follows `onCompanionCloudChanged`. Old-owner responses and pushes are dropped, and so is a
 * refresh answered after a newer push.
 */
import { useEffect, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  EMPTY_COMPANION_CLOUD_SNAPSHOT,
  type CompanionCloudSnapshot,
} from '../../../shared/companionCloud';

type MakerApi = Window['electronAPI']['maker'];

let snapshot: CompanionCloudSnapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
let owner = getDataOwnerGeneration();
// Counts pushes: a refresh answered after a push may carry the older snapshot.
let pushes = 0;
let hydratedOwner = '';
let flight: { owner: typeof owner; promise: Promise<void>; refreshAgain: boolean } | undefined;
let users = 0;
let unsubscribePush: (() => void) | null = null;
const listeners = new Set<() => void>();

export function companionCloudApi(): MakerApi | null {
  if (typeof window === 'undefined') return null;
  const maker = window.electronAPI?.maker;
  return maker && typeof maker.getCompanionCloudState === 'function' ? maker : null;
}

function apply(next: CompanionCloudSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function accept(next: CompanionCloudSnapshot): void {
  // A process starts with an empty registry before /me and /actors return.
  // That is not an authoritative deletion of the saved companion list.
  if (!next.enabled && !next.humanActorId && snapshot.actors.length) {
    // Keep the cached roster for display while main restores its registry. Its
    // owner-scoped persisted demotions already apply, including while offline.
    const demotedBotIds = [...new Set([...snapshot.demotedBotIds, ...next.demotedBotIds])];
    if (demotedBotIds.length !== snapshot.demotedBotIds.length) apply({ ...snapshot, demotedBotIds });
    return;
  }
  if (next.enabled) {
    const ids = new Set(next.actors.map(actor => actor.externalId));
    for (const actor of snapshot.actors) if (!ids.has(actor.externalId)) {
      void companionCloudApi()?.chatDisplayCache?.({ action: 'remove', key: `companion:${actor.externalId}`, owner }).catch(() => undefined);
    }
  }
  apply(next);
  if (next.enabled || next.humanActorId) {
    void companionCloudApi()?.chatDisplayCache?.({ action: 'write', key: 'cloud-homes', owner, value: next }).catch(() => undefined);
  }
}

function hydrate(): void {
  const stamp = JSON.stringify(owner);
  if (!owner.dataOwnerId || hydratedOwner === stamp) return;
  hydratedOwner = stamp;
  const requestOwner = owner;
  void companionCloudApi()?.chatDisplayCache?.({ action: 'read', key: 'cloud-homes', owner }).then(value => {
    const cached = value as CompanionCloudSnapshot | null;
    if (!isDataOwnerGenerationCurrent(requestOwner) || snapshot.enabled || snapshot.humanActorId
      || !cached || !Array.isArray(cached.actors) || !Array.isArray(cached.demotedBotIds)
      || !cached.actors.every(actor => actor && typeof actor.id === 'string' && typeof actor.externalId === 'string' && typeof actor.name === 'string')) return;
    apply({ ...cached, demotedBotIds: [...new Set([...cached.demotedBotIds, ...snapshot.demotedBotIds])] });
  }).catch(() => undefined);
}

function ensureOwner(): void {
  if (isDataOwnerGenerationCurrent(owner)) return;
  owner = getDataOwnerGeneration();
  snapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
}

/** Re-reads the snapshot; resolves once the answer is applied (or dropped as superseded), never rejects. */
export function refreshCompanionCloudSettled(): Promise<void> {
  ensureOwner();
  const api = companionCloudApi();
  if (!api) return Promise.resolve();
  hydrate();
  if (flight?.owner === owner) return flight.promise;
  const requestOwner = owner;
  const request = { owner: requestOwner, refreshAgain: false, promise: Promise.resolve() };
  flight = request;
  request.promise = (async () => {
    do {
      request.refreshAgain = false;
      const revision = pushes;
      const next = await Promise.resolve().then(() => api.getCompanionCloudState()).catch(() => null);
      if (isDataOwnerGenerationCurrent(requestOwner) && pushes === revision && next) accept(next);
    } while (request.refreshAgain && users > 0 && isDataOwnerGenerationCurrent(requestOwner));
  })().finally(() => { if (flight === request) flight = undefined; });
  return request.promise;
}

export function refreshCompanionCloud(): void {
  void refreshCompanionCloudSettled();
}

function start(): () => void {
  users += 1;
  if (users === 1) {
    const api = companionCloudApi();
    if (api && typeof api.onCompanionCloudChanged === 'function') {
      unsubscribePush = api.onCompanionCloudChanged((next, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        ensureOwner();
        pushes += 1;
        if (next === null) {
          if (flight?.owner === owner) flight.refreshAgain = true;
          else refreshCompanionCloud();
        } else accept(next);
      });
    }
    refreshCompanionCloud();
  }
  return () => {
    users = Math.max(0, users - 1);
    if (users === 0) {
      unsubscribePush?.();
      unsubscribePush = null;
    }
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function read(): CompanionCloudSnapshot {
  ensureOwner();
  return snapshot;
}

/** Live companion homes; inert (`enabled: false`) on servers without the feature. */
export function useCompanionCloud(): CompanionCloudSnapshot {
  useEffect(() => start(), []);
  return useSyncExternalStore(subscribe, read, read);
}

/** Latest snapshot outside React (e.g. while waiting for a companion to arrive here). */
export function getCompanionCloudSnapshot(): CompanionCloudSnapshot {
  return read();
}

/** Test-only reset of the module mirror. */
export function resetCompanionCloudStoreForTests(next: CompanionCloudSnapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT): void {
  owner = getDataOwnerGeneration();
  hydratedOwner = '';
  pushes++;
  flight = undefined;
  apply(next);
}
