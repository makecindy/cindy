export const CREDENTIAL_STORE_UNREADABLE_ESCALATION_THRESHOLD = 5;

export interface CredentialStoreHealth {
  readonly unavailable: boolean;
  noteReadFailure(): boolean;
  noteStartupFailure(): void;
  noteRecovered(): boolean;
  reset(): void;
}

export function createCredentialStoreHealth(
  threshold: number = CREDENTIAL_STORE_UNREADABLE_ESCALATION_THRESHOLD,
): CredentialStoreHealth {
  let consecutiveFailures = 0;
  let unavailable = false;
  return {
    get unavailable(): boolean {
      return unavailable;
    },
    noteReadFailure(): boolean {
      consecutiveFailures += 1;
      if (unavailable || consecutiveFailures < threshold) return false;
      unavailable = true;
      return true;
    },
    noteStartupFailure(): void {
      consecutiveFailures = threshold;
      unavailable = true;
    },
    noteRecovered(): boolean {
      consecutiveFailures = 0;
      if (!unavailable) return false;
      unavailable = false;
      return true;
    },
    reset(): void {
      consecutiveFailures = 0;
      unavailable = false;
    },
  };
}
