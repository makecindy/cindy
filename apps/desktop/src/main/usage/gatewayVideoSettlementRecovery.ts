import type { GatewayVideoSettlementRecord } from './gatewayVideoSettlementRecord.js';
import type { GatewayVideoBillingProjection } from './gatewayVideoSettlementHeader.js';
import { VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS, videoSettlementNextRetryAt } from './gatewayVideoSettlementPollCore.js';

export interface VideoSettlementRecoveryPorts {
  now(): number;
  isCurrent(): boolean;
  getNextDue(now: number): Promise<GatewayVideoSettlementRecord | null>;
  fetch(record: GatewayVideoSettlementRecord, signal?: AbortSignal): Promise<{
    projection: GatewayVideoBillingProjection;
    retryAt?: number;
  }>;
  observe(record: GatewayVideoSettlementRecord, projection: GatewayVideoBillingProjection): Promise<'complete' | 'pending' | 'conflict'>;
  defer(record: GatewayVideoSettlementRecord, next: { attempt: number; nextCheckAt: number | null }): Promise<void>;
}

export async function recoverOneVideoSettlement(
  ports: VideoSettlementRecoveryPorts,
  signal?: AbortSignal,
): Promise<{ processed: boolean; retryAt?: number }> {
  const current = () => ports.isCurrent() && !signal?.aborted;
  if (!current()) return { processed: false };
  const record = await ports.getNextDue(ports.now());
  if (!current() || !record || record.settlement.state !== 'pending') return { processed: false };
  const now = ports.now();
  if (record.nextCheckAt === null || record.nextCheckAt > now) return { processed: false };
  if (now >= record.binding.createdAt + VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS) {
    await ports.defer(record, { attempt: record.attempt, nextCheckAt: null });
    return { processed: true };
  }

  let result: Awaited<ReturnType<VideoSettlementRecoveryPorts['fetch']>> | undefined;
  try {
    result = await ports.fetch(record, signal);
  } catch {
    if (!current()) return { processed: false };
  }
  if (!current()) return { processed: false };
  const state = result ? await ports.observe(record, result.projection) : 'pending';
  if (!current()) return { processed: false };
  if (state !== 'complete') {
    const attempt = record.attempt + 1;
    const nextCheckAt = state === 'conflict' ? null : videoSettlementNextRetryAt({
      createdAt: record.binding.createdAt, attempt, now: ports.now(), retryAt: result?.retryAt,
    });
    await ports.defer(record, { attempt, nextCheckAt });
  }
  return { processed: true, ...(result?.retryAt !== undefined ? { retryAt: result.retryAt } : {}) };
}
