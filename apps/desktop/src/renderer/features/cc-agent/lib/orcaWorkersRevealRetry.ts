import type { RsbWindowCommandRouteResult } from '../../../../shared/rightSidebarWindow';

const DEFAULT_MAX_ATTEMPTS = 20;
const DEFAULT_RETRY_DELAY_MS = 50;

export interface RevealOrcaWorkersWithRetryOptions {
  reveal: () => Promise<RsbWindowCommandRouteResult>;
  maxAttempts?: number;
  retryDelayMs?: number;
  wait?: (delayMs: number) => Promise<void>;
}

export function didOpenOrcaWorkersTab(result: RsbWindowCommandRouteResult): boolean {
  return result === 'attached' || result === 'routed';
}

export async function revealOrcaWorkersWithRetry({
  reveal,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  wait = (delayMs) => new Promise((resolve) => window.setTimeout(resolve, delayMs)),
}: RevealOrcaWorkersWithRetryOptions): Promise<RsbWindowCommandRouteResult> {
  const attempts = Math.max(1, maxAttempts);
  let result = await reveal();
  for (let attempt = 1; result === 'stale-context' && attempt < attempts; attempt += 1) {
    await wait(retryDelayMs);
    result = await reveal();
  }
  return result;
}

export async function withOrcaTabLifecycle(
  sessionId: string,
  operation: 'enable' | 'reconcile' | 'close',
  run: () => Promise<void>,
): Promise<void> {
  const locks = navigator.locks;
  if (!locks) {
    if (operation === 'enable') await run();
    return;
  }
  await locks.request(
    `orca-tab-lifecycle:${sessionId}`,
    { ifAvailable: operation === 'reconcile' },
    async lock => { if (lock) await run(); },
  );
}
