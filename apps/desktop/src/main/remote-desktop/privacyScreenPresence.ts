const activeOwners = new Set<object>();
const listeners = new Set<(active: boolean) => void>();
let transitionEpoch = 0;

export function isLocalPrivacyScreenActive(): boolean {
  return activeOwners.size > 0;
}

export function getLocalPrivacyScreenEpoch(): number {
  return transitionEpoch;
}

export function setLocalPrivacyScreenActive(owner: object, active: boolean): void {
  const wasActive = activeOwners.size > 0;
  if (active) activeOwners.add(owner);
  else activeOwners.delete(owner);
  const nowActive = activeOwners.size > 0;
  if (wasActive === nowActive) return;
  transitionEpoch += 1;
  for (const listener of [...listeners]) {
    try {
      listener(nowActive);
    } catch {
    }
  }
}

export function onLocalPrivacyScreenChange(listener: (active: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetLocalPrivacyScreenPresenceForTests(): void {
  activeOwners.clear();
  listeners.clear();
  transitionEpoch = 0;
}
