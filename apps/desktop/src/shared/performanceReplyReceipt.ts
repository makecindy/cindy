/** Local, opt-in performance receipt; never sent through device-link. */
export const PERFORMANCE_REPLY_RECEIPT_CHANNEL = 'performance-trace:reply-receipt';

export type PerformanceReplyReceipt =
  | { stage: 'stream-commit'; recordingId: string; sessionId: string; persistId: string;
      oldestAgeMs: number; latestAgeMs: number; deltaCount: number; storeBatchCount: number }
  | { stage: 'final-ingress'; recordingId: string; sessionId: string; persistId: string }
  | { stage: 'final-layout'; recordingId: string; sessionId: string; persistId: string; rendererLagMs: number; commitEpochMs: number }
  | { stage: 'ingress'; sessionId: string; persistId: string }
  | { stage: 'dom-commit'; sessionId: string; persistId: string; rendererLagMs: number };

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128
  && !/[\r\n\0]/.test(value);

export function parsePerformanceReplyReceipt(value: unknown, expectedRecordingId?: string | null): PerformanceReplyReceipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if ((data.stage === 'final-ingress' || data.stage === 'final-layout' || data.stage==='stream-commit') && expectedRecordingId !== undefined
    && data.recordingId !== expectedRecordingId) return null;
  if (!validId(data.sessionId) || !validId(data.persistId)) return null;
  if(data.stage==='stream-commit' && validId(data.recordingId) && Object.keys(data).length===8 &&
    typeof data.oldestAgeMs==='number' && Number.isFinite(data.oldestAgeMs) && data.oldestAgeMs>=0 && data.oldestAgeMs<=120_000 &&
    typeof data.latestAgeMs==='number' && Number.isFinite(data.latestAgeMs) && data.latestAgeMs>=0 && data.latestAgeMs<=data.oldestAgeMs &&
    typeof data.deltaCount==='number' && Number.isSafeInteger(data.deltaCount) && data.deltaCount>0 && data.deltaCount<=1_000_000 &&
    typeof data.storeBatchCount==='number' && Number.isSafeInteger(data.storeBatchCount) && data.storeBatchCount>0 && data.storeBatchCount<=1_000_000)
      return {stage:'stream-commit',recordingId:data.recordingId,sessionId:data.sessionId,persistId:data.persistId,
        oldestAgeMs:data.oldestAgeMs,latestAgeMs:data.latestAgeMs,deltaCount:data.deltaCount,storeBatchCount:data.storeBatchCount};
  if (data.stage === 'final-ingress' && validId(data.recordingId) && Object.keys(data).length === 4)
    return { stage: 'final-ingress', recordingId: data.recordingId, sessionId: data.sessionId, persistId: data.persistId };
  if (data.stage === 'final-layout' && validId(data.recordingId) && Object.keys(data).length === 6
    && typeof data.commitEpochMs === 'number' && Number.isFinite(data.commitEpochMs) && data.commitEpochMs > 0
    && typeof data.rendererLagMs === 'number' && Number.isFinite(data.rendererLagMs)
    && data.rendererLagMs >= 0 && data.rendererLagMs <= 120_000)
    return { stage: 'final-layout', recordingId: data.recordingId, sessionId: data.sessionId, persistId: data.persistId,
      commitEpochMs: data.commitEpochMs, rendererLagMs: data.rendererLagMs };
  if (data.stage === 'ingress' && Object.keys(data).length === 3)
    return { stage: 'ingress', sessionId: data.sessionId, persistId: data.persistId };
  if (data.stage === 'dom-commit' && Object.keys(data).length === 4
    && typeof data.rendererLagMs === 'number' && Number.isFinite(data.rendererLagMs)
    && data.rendererLagMs >= 0 && data.rendererLagMs <= 120_000)
    return { stage: 'dom-commit', sessionId: data.sessionId, persistId: data.persistId,
      rendererLagMs: data.rendererLagMs };
  return null;
}
