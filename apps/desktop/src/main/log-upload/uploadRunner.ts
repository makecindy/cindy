import type { LogUploadReason } from '../../shared/logUpload';
import { AUTO_UPLOAD_MIN_INTERVAL_MS } from './limits';
import { evaluateGate, type ConsentGateDeps, type GateVerdict } from './consentGate';
import type { ClaimedMarker, PendingMarkerStore } from './pendingMarkers';
import type { LogSinkResult, SendLogsOptions } from './logSink';
import type { CollectResult, LogUploadMeta, LogUploadTarget } from './types';

export type UploadOutcome =
  | { kind: 'uploaded'; uploadCode: string; recordCount: number }
  | { kind: 'skipped-not-configured' }
  | { kind: 'skipped-no-consent' }
  | { kind: 'skipped-crash-auto-off' }
  | { kind: 'skipped-consent-unknown' }
  | { kind: 'skipped-throttled' }
  | { kind: 'empty' }
  | { kind: 'failed'; status: number }
  | { kind: 'error' };

export interface UploadRunnerDeps {
  gate: ConsentGateDeps;
  evaluateManualConsent?(): Promise<GateVerdict>;
  resolveTarget(): LogUploadTarget | null;
  collect(request: { reason: LogUploadReason; anchors: number[] }): Promise<CollectResult>;
  send(
    target: LogUploadTarget,
    meta: LogUploadMeta,
    records: CollectResult['records'],
    options?: SendLogsOptions,
  ): Promise<LogSinkResult>;
  buildMeta(args: {
    uploadCode: string;
    reason: LogUploadReason;
    crashToken?: string;
    crashAtMs?: number;
  }): LogUploadMeta;
  generateUploadCode(): string;
  markers: PendingMarkerStore;
  now(): number;
  log: {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
  };
}

export interface RunUploadRequest {
  reason: LogUploadReason;
  anchors: number[];
  claimed: ClaimedMarker[];
  crashToken?: string;
  crashAtMs?: number;
}

let lastAutoUploadAtMs = 0;

export function resetThrottleForTests(): void {
  lastAutoUploadAtMs = 0;
}

export async function runUpload(
  deps: UploadRunnerDeps,
  request: RunUploadRequest,
): Promise<UploadOutcome> {
  try {
    return await runUploadInner(deps, request);
  } catch (err) {
    deps.log.warn('log upload threw (swallowed)', err);
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    return { kind: 'error' };
  }
}

async function runUploadInner(
  deps: UploadRunnerDeps,
  request: RunUploadRequest,
): Promise<UploadOutcome> {
  const verdict = request.reason === 'manual' && deps.evaluateManualConsent
    ? await deps.evaluateManualConsent()
    : evaluateGate(deps.gate, request.reason);
  if (verdict.kind === 'denied') {
    if (verdict.reason === 'not-configured') {
      for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
      return { kind: 'skipped-not-configured' };
    }
    for (const claim of request.claimed) deps.markers.resolveClaimed(claim);
    deps.markers.clearAll();
    switch (verdict.reason) {
      case 'no-consent':
        return { kind: 'skipped-no-consent' };
      case 'crash-auto-off':
        return { kind: 'skipped-crash-auto-off' };
    }
  }
  if (verdict.kind === 'unknown') {
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    return { kind: 'skipped-consent-unknown' };
  }

  const previousAutoUploadAtMs = lastAutoUploadAtMs;
  const restoreThrottle = (): void => {
    if (request.reason !== 'manual') lastAutoUploadAtMs = previousAutoUploadAtMs;
  };
  if (request.reason !== 'manual') {
    const since = deps.now() - lastAutoUploadAtMs;
    if (lastAutoUploadAtMs > 0 && since < AUTO_UPLOAD_MIN_INTERVAL_MS) {
      for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
      return { kind: 'skipped-throttled' };
    }
    lastAutoUploadAtMs = deps.now();
  }

  const target = deps.resolveTarget();
  if (!target) {
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    return { kind: 'skipped-not-configured' };
  }

  const collected = await deps.collect({ reason: request.reason, anchors: request.anchors });
  if (collected.records.length === 0) {
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    restoreThrottle();
    deps.log.info('log upload collected 0 records; keeping pending markers', collected.stats);
    return { kind: 'empty' };
  }

  const uploadCode = deps.generateUploadCode();
  const meta = deps.buildMeta({
    uploadCode,
    reason: request.reason,
    crashToken: request.crashToken,
    crashAtMs: request.crashAtMs,
  });
  const sendOptions: SendLogsOptions | undefined =
    request.anchors.length > 0 ? { anchors: request.anchors } : undefined;
  const result = sendOptions
    ? await deps.send(target, meta, collected.records, sendOptions)
    : await deps.send(target, meta, collected.records);

  if (!result.ok) {
    for (const claim of request.claimed) deps.markers.releaseClaimed(claim);
    if (result.status === 0 && result.sentRecords === 0) restoreThrottle();
    deps.log.warn(
      `log upload failed: code=${uploadCode} status=${result.status} ` +
        `batches=${result.batches} sentRecords=${result.sentRecords}`,
      result.error,
    );
    return { kind: 'failed', status: result.status };
  }

  const covered = new Set(collected.coveredAnchors);
  let keptUncovered = 0;
  for (const claim of request.claimed) {
    if (covered.has(claim.marker.crashAtMs)) {
      deps.markers.resolveClaimed(claim);
    } else {
      deps.markers.releaseClaimed(claim);
      keptUncovered += 1;
    }
  }

  deps.log.info(
    `log upload succeeded: code=${uploadCode} reason=${request.reason} ` +
      `records=${result.records} batches=${result.batches} ` +
      `lookbackDays=${collected.stats.lookbackDays} bytesRead=${collected.stats.bytesRead} ` +
      `droppedBySource=${collected.stats.droppedBySource} droppedByCap=${collected.stats.droppedByCap} ` +
      `keptUncoveredMarkers=${keptUncovered}`,
  );

  return { kind: 'uploaded', uploadCode, recordCount: result.records };
}
