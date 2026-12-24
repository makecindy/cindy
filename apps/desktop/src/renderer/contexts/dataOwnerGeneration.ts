import {
  isDataOwnerPushStamp,
  type DataOwnerPushStamp,
} from '../../shared/dataOwnerPush';

export interface DataOwnerGeneration {
  readonly dataOwnerId: string | null;
  readonly generation: number;
  readonly boundaryPending?: true;
}

let current: DataOwnerGeneration = {
  dataOwnerId: null,
  generation: 0,
};

const listeners = new Set<() => void>();
export function subscribeDataOwnerGeneration(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setDataOwnerGeneration(dataOwnerId: string | null, generation?: number, boundaryPending = false): void {
  const nextGeneration =
    typeof generation === 'number' && Number.isInteger(generation) && generation >= 0
      ? generation
      : current.generation + 1;
  if (current.dataOwnerId === dataOwnerId && current.generation === nextGeneration
    && (current.boundaryPending === true) === boundaryPending) return;
  current = {
    dataOwnerId,
    generation: nextGeneration,
    ...(boundaryPending ? { boundaryPending: true } : {}),
  };
  for (const listener of listeners) listener();
}

export function getDataOwnerGeneration(): DataOwnerGeneration {
  return current;
}

export function isDataOwnerGenerationCurrent(
  owner: DataOwnerGeneration,
): boolean {
  return (
    current.dataOwnerId === owner.dataOwnerId
    && current.generation === owner.generation
  );
}

export function isDataOwnerIdCurrent(owner: DataOwnerGeneration): boolean {
  return current.dataOwnerId === owner.dataOwnerId;
}

export function isDataOwnerPushStampCurrent(stamp: unknown): stamp is DataOwnerPushStamp {
  if (!isDataOwnerPushStamp(stamp)) return false;
  return (
    current.dataOwnerId === stamp.dataOwnerId &&
    current.generation === stamp.ownerGeneration
  );
}

export function isDataOwnerPushCurrent(ownerStamp: unknown): boolean {
  return ownerStamp === undefined || isDataOwnerPushStampCurrent(ownerStamp);
}

export const __testing = {
  reset(): void {
    current = { dataOwnerId: null, generation: 0 };
  },
};
