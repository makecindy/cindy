import * as storage from './storage.js';
import { scopeSlot } from './moduleScope.js';

const owner_SLOT = Symbol('feishu.owner');
function createOwnerState() {
  return {
    allowed: new Set() as Set<string>,
  };
}
const S = () => scopeSlot(owner_SLOT, createOwnerState);

export function loadFromDisk(): void {
  S().allowed = new Set();
  const owner = storage.readOwnerOpenId();
  if (owner) S().allowed.add(owner);
}

export function getAllowed(): ReadonlyArray<string> {
  return Array.from(S().allowed);
}

export function check(senderOpenId: string): boolean {
  return S().allowed.has(senderOpenId);
}

export function firstAllowed(): string | null {
  const it = S().allowed.values().next();
  return it.done ? null : (it.value as string);
}

export function tryClaimOwner(senderOpenId: string): boolean {
  if (S().allowed.size > 0) return false;
  const ok = storage.writeOwnerOpenId(senderOpenId);
  if (!ok) return false;
  S().allowed.add(senderOpenId);
  return true;
}

export function clear(): void {
  storage.clearOwnerOpenId();
  S().allowed = new Set();
}
