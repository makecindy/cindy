/**
 * Tracks whether any local privacy screen (away cover, remote-exit cover, or
 * in-session remote-desktop privacy mask) is currently covering this computer's
 * physical displays. Local visual alerts (macOS Live Activity and desktop
 * Notification banners) subscribe to stay suppressed while the screen is covered.
 */
const activeOwners = new Set<object>();
const listeners = new Set<(active: boolean) => void>();
let transitionEpoch = 0;

export function isLocalPrivacyScreenActive(): boolean {
  return activeOwners.size > 0;
}

/** Monotonically incremented whenever local privacy/away-cover presence toggles on or off. */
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
      // A listener failure must never interrupt privacy screen setup or teardown.
    }
  }
}

export function onLocalPrivacyScreenChange(listener: (active: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test-only reset for isolated unit tests that leave mock PrivacyScreen instances unstopped. */
export function resetLocalPrivacyScreenPresenceForTests(): void {
  activeOwners.clear();
  listeners.clear();
  transitionEpoch = 0;
}
