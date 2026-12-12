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

export async function drainGeneratedImageRecovery(): Promise<void> {
  await drain?.();
}

export async function reconcileGeneratedImageRecovery(): Promise<void> {
  await reconcile?.();
}
