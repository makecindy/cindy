export class RelayOperationExpired extends Error {}

export function handleRelayOfferFailure(
  error: unknown,
  assertOwner: () => void,
  recordFailure: () => void,
): void {
  if (error instanceof RelayOperationExpired) return;
  try {
    assertOwner();
  } catch {
    return;
  }
  recordFailure();
}

export function finishRelayOfferRead(
  current: Promise<void> | null,
  finished: Promise<void> | null,
): Promise<void> | null {
  return current === finished ? null : current;
}

export function rethrowExpiredRelayOperation(error: unknown): void {
  if (error instanceof RelayOperationExpired) throw error;
}
