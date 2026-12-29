import { retryAfterDeadline } from '@cindy/auth-client';
import { readGatewayVideoBilling, type GatewayVideoBillingProjection } from './gatewayVideoSettlementHeader.js';

export const VIDEO_SETTLEMENT_MAX_BACKGROUND_ATTEMPTS = 10;
export const VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS = 7 * 24 * 60 * 60_000;
const INITIAL_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;

export function videoSettlementRetryDelay(attempt: number): number | null {
  if (!Number.isSafeInteger(attempt) || attempt < 0 || attempt >= VIDEO_SETTLEMENT_MAX_BACKGROUND_ATTEMPTS) return null;
  return Math.min(INITIAL_RETRY_MS * 2 ** attempt, MAX_RETRY_MS);
}

export function videoSettlementNextRetryAt(input: {
  createdAt: number;
  attempt: number;
  now: number;
  retryAt?: number;
}): number | null {
  const delay = videoSettlementRetryDelay(input.attempt);
  if (delay === null) return null;
  const next = Math.max(input.now + delay, input.retryAt ?? 0);
  return next < input.createdAt + VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS ? next : null;
}

function isSettlementRoute(path: string, taskId: string | undefined): boolean {
  const split = path.indexOf('?');
  if (split < 0) return !/[\\#]/.test(path);
  if (!taskId || /[\\?#]/.test(path.slice(0, split))) return false;
  const query = /^[A-Za-z0-9_.-]{1,64}=([^&#\\]+)$/.exec(path.slice(split + 1));
  return query?.[1] === encodeURIComponent(taskId);
}

export type GatewayVideoSettlementFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchGatewayVideoSettlementWith(outboundFetch: GatewayVideoSettlementFetch, input: {
  baseUrl: string;
  apiKey: string;
  path: string;
  taskId?: string;
  assertCurrent(): void;
  signal?: AbortSignal;
}): Promise<{ projection: GatewayVideoBillingProjection; retryAt?: number }> {
  const base = new URL(input.baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      !input.path.startsWith('/') || input.path.startsWith('//') || !isSettlementRoute(input.path, input.taskId)) {
    throw new Error('Invalid video settlement polling route');
  }
  const url = new URL(input.path, base.origin);
  if (url.origin !== base.origin || url.pathname + url.search !== input.path) {
    throw new Error('Invalid video settlement polling path');
  }
  input.assertCurrent();
  const timeout = AbortSignal.timeout(20_000);
  const response = await outboundFetch(url.href, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      Accept: 'application/json',
    },
    redirect: 'error',
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  });
  try {
    input.assertCurrent();
    input.signal?.throwIfAborted();
    const projection = readGatewayVideoBilling(response);
    const retryAt = response.status === 429 || response.status === 503
      ? retryAfterDeadline(response) : undefined;
    return { projection, ...(retryAt !== undefined ? { retryAt } : {}) };
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}
