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
let verifiedSnapshot: CompanionCloudSnapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
let owner = getDataOwnerGeneration();
let pushes = 0;
let hydratedOwner = '';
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
  if (!next.enabled && !next.humanActorId && snapshot.actors.length) {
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
  verifiedSnapshot = next;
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
  verifiedSnapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
}

export function refreshCompanionCloudSettled(): Promise<void> {
  ensureOwner();
  const api = companionCloudApi();
  if (!api) return Promise.resolve();
  hydrate();
  const requestOwner = owner;
  const requestPushes = pushes;
  return Promise.resolve().then(() => api.getCompanionCloudState()).then((next) => {
    if (isDataOwnerGenerationCurrent(requestOwner) && pushes === requestPushes && next) accept(next);
  }).catch(() => undefined);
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
        accept(next);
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

function readVerified(): CompanionCloudSnapshot {
  ensureOwner();
  return verifiedSnapshot;
}

export function useCompanionCloud(verifiedOnly = false): CompanionCloudSnapshot {
  useEffect(() => start(), []);
  const readSnapshot = verifiedOnly ? readVerified : read;
  return useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
}

export function getCompanionCloudSnapshot(): CompanionCloudSnapshot {
  return read();
}

export function resetCompanionCloudStoreForTests(next: CompanionCloudSnapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT): void {
  owner = getDataOwnerGeneration();
  hydratedOwner = '';
  verifiedSnapshot = next;
  apply(next);
}
