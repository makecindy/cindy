import { randomUUID } from 'node:crypto';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

interface ReviewBinding extends HostIpcOwnerStamp {
  database: string;
  sourceSessionId: string;
  operationId: string;
}

/** The original Desktop main owns this object for exactly one account lifetime. */
export function createReviewTransferGrants(current: () => HostIpcOwnerStamp) {
  const owner = { ...current() };
  const entries = new Map<string, { binding: ReviewBinding; childId?: string }>();
  let retired = false;
  const active = () => {
    const now = current();
    return !retired && !!owner.dataOwnerId && owner.dataOwnerId === now.dataOwnerId && owner.ownerGeneration === now.ownerGeneration;
  };
  return {
    confirm(database: string, sourceSessionId: string) {
      if (!active()) throw new Error('Review owner retired');
      const binding = { ...owner, database, sourceSessionId, operationId: randomUUID() };
      entries.set(binding.operationId, { binding: { ...binding } });
      return binding;
    },
    bind(original: ReviewBinding, childId: string) {
      const entry = entries.get(original.operationId);
      if (!active() || !entry || entry.childId || !childId || !matches(entry.binding, original)) return false;
      entry.childId = childId;
      return true;
    },
    consume(original: ReviewBinding, childId: string) {
      const entry = entries.get(original.operationId);
      if (!active() || !entry || !entry.childId || entry.childId !== childId || !matches(entry.binding, original)) return false;
      entries.delete(original.operationId);
      return true;
    },
    forget(operationId: string) { entries.delete(operationId); },
    retire() { retired = true; entries.clear(); },
  };
}

function matches(a: ReviewBinding, b: ReviewBinding) {
  return a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration &&
    a.database === b.database && a.sourceSessionId === b.sourceSessionId && a.operationId === b.operationId;
}
