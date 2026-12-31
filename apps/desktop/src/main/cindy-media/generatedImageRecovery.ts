let reconcile: ((signal?: AbortSignal) => Promise<void>) | undefined;
let recover: ((sessionId: string) => Promise<void>) | undefined;
let drain: (() => Promise<void>) | undefined;
export function setGeneratedImageRecovery(
  callback: (sessionId: string) => Promise<void>,
  cleanup?: (signal?: AbortSignal) => Promise<void>,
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

export async function reconcileGeneratedImageRecovery(signal?: AbortSignal): Promise<void> {
  await reconcile?.(signal);
}
