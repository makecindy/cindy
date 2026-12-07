/** Read-side recovery hook; registered by the Maker Host, without a localDb → Maker cycle. */
let reconcile: (() => Promise<void>) | undefined;
let recover: ((sessionId: string) => Promise<void>) | undefined;
let drain: (() => Promise<void>) | undefined;
export function setGeneratedImageRecovery(
  callback: (sessionId: string) => Promise<void>,
  cleanup?: () => Promise<void>,
  settle?: () => Promise<void>,
): void {
  recover = callback;
  reconcile = cleanup;
  drain = settle;
}
export async function recoverGeneratedImagesForHistory(sessionId: string): Promise<void> {
  await recover?.(sessionId);
}

/**
 * Waits for the recoveries already running (history reads start them without awaiting them);
 * starts none, so a read that did not start one leaves nothing to wait for.
 */
export async function drainGeneratedImageRecovery(): Promise<void> {
  await drain?.();
}

/** Resume owner-scoped cleanup receipts after restart; never starts generation. */
export async function reconcileGeneratedImageRecovery(): Promise<void> {
  await reconcile?.();
}
