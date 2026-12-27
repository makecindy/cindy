import { createLogger } from '../../desktop/src/main/logger.js';

const log = createLogger('host-provider-account-usage');
const lastFailure = new Map<string, number>();

export function recordQuotaFailure(scope: string, error: unknown): void {
  const stage = scope.split(':', 1)[0] ?? 'unknown';
  const code: unknown = error instanceof Error ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
  const reason = code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EACCES' || code === 'SQLITE_BUSY'
    ? code : error instanceof TypeError ? 'TYPE_ERROR' : 'COLLECTION_FAILED';
  const key = stage + ':' + reason;
  const now = performance.now();
  if (now - (lastFailure.get(key) ?? -Infinity) < 60_000) return;
  lastFailure.set(key, now);
  log.warn('quota collection failed', { stage, reason });
}
