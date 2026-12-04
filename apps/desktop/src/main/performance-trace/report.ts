import { unknownWorkerResources, type WorkerResourceData } from '../localDb/client/workerResources.js';
import type { LocalTraceData } from './otel';
import type { TaskTraceSummary } from './task-summary';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from '../log-upload/redact';
import type { PerformanceTraceEvent, PerformanceTraceMode } from '../../shared/performanceTrace';
import { TRACE_MAX_EVENTS } from '../../shared/performanceTrace';
import { TRACE_OPERATIONS } from './measure';

const LABELS: Record<PerformanceTraceEvent['kind'], ReadonlySet<string>> = {
  'long-task': new Set(['main-thread']),
  input: new Set(['click', 'pointerdown', 'keydown']),
  composition: new Set(['start', 'end']),
  visibility: new Set(['visible', 'hidden', 'focused', 'blurred', 'minimized', 'restored']),
  ipc: TRACE_OPERATIONS,
  operation: new Set(['companion.entry.read', 'composer.submit.prepare', 'composer.submit.handoff', 'maker:send.roundtrip', 'maker:input:enqueue.roundtrip']),
  'reply-stream': new Set(['reply.stream.dom_commit', 'reply.stream.skipped_hidden',
    'reply.stream.skipped_offscreen', 'reply.stream.skipped_unmounted']),
};
export function projectTraceEvent(
  value: unknown,
  start: number,
  now: number,
): PerformanceTraceEvent | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.kind !== 'string' ||
    !Object.hasOwn(LABELS, v.kind) ||
    typeof v.label !== 'string' ||
    !LABELS[v.kind as PerformanceTraceEvent['kind']].has(v.label) ||
    typeof v.at !== 'number' ||
    !Number.isFinite(v.at) ||
    v.at < start ||
    v.at > now + 1000 ||
    typeof v.durationMs !== 'number' ||
    !Number.isFinite(v.durationMs) ||
    v.durationMs < 0 ||
    v.durationMs > 120_000
  )
    return null;
  const event: PerformanceTraceEvent = {
    at: Math.round(v.at),
    kind: v.kind as PerformanceTraceEvent['kind'],
    label: v.label,
    durationMs: Math.round(v.durationMs * 100) / 100,
  };
  if (event.kind === 'operation' && ['ok', 'error', 'cancelled'].includes(String(v.outcome)))
    event.outcome = v.outcome as 'ok' | 'error' | 'cancelled';
  if (event.kind === 'input')
    for (const key of ['inputDelayMs', 'processingMs'] as const) {
      if (typeof v[key] === 'number' && Number.isFinite(v[key]) && v[key] >= 0 && v[key] <= 120_000)
        event[key] = Math.round(v[key]);
    }
  if (event.kind === 'reply-stream') {
    if (typeof v.deltaCount !== 'number' || !Number.isInteger(v.deltaCount)
      || v.deltaCount < 1 || v.deltaCount > 1_000_000
      || typeof v.storeBatchCount !== 'number' || !Number.isInteger(v.storeBatchCount)
      || v.storeBatchCount < 1 || v.storeBatchCount > v.deltaCount
      || typeof v.latestAgeMs !== 'number' || !Number.isFinite(v.latestAgeMs)
      || v.latestAgeMs < 0 || v.latestAgeMs > v.durationMs) return null;
    event.deltaCount = v.deltaCount;
    event.storeBatchCount = v.storeBatchCount;
    event.latestAgeMs = Math.round(v.latestAgeMs * 100) / 100;
  }
  return event;
}
export interface CpuProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
    children?: number[];
  }>;
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
  truncated?: boolean;
}
export interface DatabaseWorkerSample extends WorkerResourceData { clientEpoch: number | null }
/** Fail-closed numeric projection: never serialize client/worker handles, owner IDs or errors. */
export function projectDatabaseWorkerSample(value: unknown): DatabaseWorkerSample {
  const v = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const number = (key: string): number | null => {
    const n = v[key];
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : null;
  };
  const metric = (key: string): WorkerResourceData['cpuState'] => typeof v[key] === 'string'
    && ['available', 'unsupported', 'failed', 'timeout'].includes(v[key] as string)
    ? v[key] as WorkerResourceData['cpuState'] : 'failed';
  let cpuState = metric('cpuState'), heapState = metric('heapState');
  const user = number('cpuUserMicros'), system = number('cpuSystemMicros');
  const used = number('heapUsedBytes'), total = number('heapTotalBytes');
  if (cpuState === 'available' && (user === null || system === null)) cpuState = 'failed';
  if (heapState === 'available' && (used === null || total === null || total < used)) heapState = 'failed';
  const threadId = number('threadId'), epoch = number('clientEpoch');
  return { ...unknownWorkerResources('failed'),
    status: cpuState === 'available' || heapState === 'available' ? 'available' : 'unknown',
    reason: typeof v.reason === 'string' && ['none', 'partial', 'no-worker', 'unsupported', 'failed', 'timeout', 'stale'].includes(v.reason)
      ? v.reason as WorkerResourceData['reason'] : 'failed',
    clientEpoch: epoch !== null && Number.isInteger(epoch) ? epoch : null,
    threadId: threadId !== null && Number.isInteger(threadId) && threadId > 0 ? threadId : null,
    cpuState, cpuUserMicros: cpuState === 'available' ? user : null, cpuSystemMicros: cpuState === 'available' ? system : null,
    heapState, heapUsedBytes: heapState === 'available' ? used : null, heapTotalBytes: heapState === 'available' ? total : null,
    samplingWallMs: number('samplingWallMs') ?? 0 };
}

export interface TraceSample {
  /** Per-tick resource receipt; failed/busy points carry no invented process measurements. */
  resourceQuality?: { status: 'sampled' | 'failed' | 'skipped-busy'; droppedProcesses: number };
  databaseWorker?: DatabaseWorkerSample;
  at: number;
  loopDelayMs: number;
  processes: Array<{ pid: number; type: string; cpu: number; memoryKB: number; createdAt?: number }>;
}
export interface TraceReport {
  resourceCapture?: { attempted: number; sampled: number; failed: number; skippedBusy: number; droppedProcesses: number; inFlightAtStop: number };
  mode?: PerformanceTraceMode;
  coverage?: Record<string, { status: 'complete' | 'partial' | 'unavailable' | 'disabled'; offsetMs?: number; durationMs?: number; reason?: string;
    failedSamples?: number; skippedSamples?: number; droppedProcesses?: number; inFlightAtStop?: number; attemptedSamples?: number; sampledPoints?: number }>;
  version: 1;
  reportId: string;
  startedAt: number;
  durationMs: number;
  appVersion: string;
  platform: string;
  arch: string;
  scope: 'local-desktop';
  remoteHostCaptured: false;
  partial: boolean;
  droppedEvents: number;
  events: PerformanceTraceEvent[];
  samples: TraceSample[];
  otel?: LocalTraceData;
  taskSummary?: TaskTraceSummary[];
  otelWindow?: { offsetMs: number; durationMs: number };
  chromium?: { durationMs: number; stopReason: 'buffer-full' | 'recording-ended' | 'unavailable'; bufferUsage?: number;
    exportStatus?: 'published' | 'timed-out' | 'failed' | 'discarded'; exportDurationMs?: number; artifactBytes?: number;
    exportStage?: 'native-flush' | 'copy' | 'publish'; nativeFlushMs?: number; copyMs?: number };
  profiles: Array<{ process: 'main' | 'renderer'; offsetMs: number; profile: CpuProfile }>;
}

/** Independent evidence windows: an intentionally disabled source is not a failed capture. */
export function buildTraceCoverage(report: TraceReport): NonNullable<TraceReport['coverage']> {
  const skipped = Object.values(report.otel?.skippedObservations ?? {}).some(count => count > 0);
  const light = report.mode === 'task-chain';
  const failed = Math.max(report.resourceCapture?.failed ?? 0, report.samples.filter(s => s.resourceQuality?.status === 'failed').length);
  const busy = Math.max(report.resourceCapture?.skippedBusy ?? 0, report.samples.filter(s => s.resourceQuality?.status === 'skipped-busy').length);
  const dropped = Math.max(report.resourceCapture?.droppedProcesses ?? 0, report.samples.reduce((n, s) => n + (s.resourceQuality?.droppedProcesses ?? 0), 0));
  const pending = report.resourceCapture?.inFlightAtStop ?? 0;
  const sampled = report.samples.filter(s => !s.resourceQuality || s.resourceQuality.status === 'sampled').length;
  const resourceIncomplete = failed + busy + dropped + pending > 0;
  const chromium = report.chromium;
  const exportMissing = chromium?.exportStatus !== undefined && chromium.exportStatus !== 'published';
  // Older partial reports did not record whether Chromium reached disk.
  const unverified = chromium?.exportStatus === undefined && chromium?.stopReason === 'recording-ended' && report.partial;
  const result: NonNullable<TraceReport['coverage']> = {
    otel: { status: !report.otel ? 'unavailable' : report.otel.droppedSpans || report.otel.incompleteSpans || skipped ? 'partial' : 'complete',
      ...report.otelWindow, reason: report.otel?.incompleteSpans ? 'in-flight-at-stop' : report.otel?.droppedSpans ? 'span-limit' : skipped ? 'observation-skipped' : undefined },
    chromium: light ? { status: 'disabled', reason: 'task-chain-mode' } : {
      status: !chromium || chromium.stopReason === 'unavailable' || exportMissing || unverified ? 'unavailable'
        : chromium.stopReason === 'buffer-full' ? 'partial' : 'complete',
      durationMs: chromium?.durationMs, reason: exportMissing ? 'export-'+chromium?.exportStatus
        : unverified ? 'export-unverified' : chromium?.stopReason,
    },
    resources: light ? { status: 'disabled', reason: 'task-chain-mode' } : {
      status: !sampled ? 'unavailable' : resourceIncomplete ? 'partial' : 'complete',
      durationMs: report.samples.length ? Math.max(0, report.samples[report.samples.length - 1].at - report.startedAt) : 0,
      reason: pending ? 'in-flight-at-stop' : failed ? 'resource-sampling-failed' : busy ? 'resource-sampling-busy'
        : dropped ? 'process-limit' : !sampled ? 'no-resource-observation' : undefined,
      failedSamples: failed, skippedSamples: busy, droppedProcesses: dropped, inFlightAtStop: pending,
      attemptedSamples: report.resourceCapture?.attempted ?? report.samples.length, sampledPoints: sampled,
    },
  };
  const workerSamples = report.samples.map(sample => sample.databaseWorker);
  result['database-worker-resources'] = light ? { status: 'disabled', reason: 'task-chain-mode' }
    : !workerSamples.some(sample => sample?.status === 'available')
      ? { status: 'unavailable', reason: 'no-available-worker-observation' }
      : { status: !resourceIncomplete && workerSamples.every(sample => sample?.cpuState === 'available' && sample.heapState === 'available')
          ? 'complete' : 'partial', reason: 'observed-counters-include-sampling-cost' };
  for (const process of ['main', 'renderer'] as const) {
    const profile = report.profiles.find(p => p.process === process);
    result[`${process}-cpu`] = light ? { status: 'disabled', reason: 'task-chain-mode' } : !profile
      ? { status: 'unavailable' } : { status: profile.profile.truncated ? 'partial' : 'complete', offsetMs: profile.offsetMs,
        durationMs: Math.max(0, (profile.profile.endTime - profile.profile.startTime) / 1000),
        reason: profile.profile.truncated ? 'profile-limit' : undefined };
  }
  return result;
}

/** Only Cindy-owned bundled code gets names/locations. External and evaluated code stays opaque.
 * No source text, full paths, script ids or arbitrary profiler properties enter the report. */
export function projectCpuProfile(
  profile: CpuProfile,
  appRoot: string,
  devOrigin?: string,
): CpuProfile {
  const root = path.resolve(appRoot);
  const nodes = profile.nodes.slice(0, 20_000).map((node) => {
    const frame = node.callFrame;
    let source = '';
    try {
      const url = new URL(frame.url);
      if (url.protocol === 'file:') {
        const relative = path.relative(root, fileURLToPath(url));
        if (!relative.startsWith('..') && !path.isAbsolute(relative))
          source = path.basename(relative);
      } else if (devOrigin && url.origin === devOrigin) source = path.posix.basename(url.pathname);
    } catch {
      if (path.isAbsolute(frame.url)) {
        const relative = path.relative(root, frame.url);
        if (!relative.startsWith('..') && !path.isAbsolute(relative))
          source = path.basename(relative);
      }
    }
    if (!/^[\w.-]{1,120}\.[cm]?[jt]sx?$/.test(source)) source = '';
    const internal = ['(root)', '(idle)', '(program)', '(garbage collector)'].includes(
      frame.functionName,
    );
    const name = internal
      ? frame.functionName
      : source && /^[\w.$ <>:-]{1,120}$/.test(frame.functionName)
        ? redact(frame.functionName)
        : '(external or anonymous)';
    return {
      id: node.id,
      callFrame: {
        functionName: name,
        url: source,
        lineNumber: source ? frame.lineNumber : -1,
        columnNumber: source ? frame.columnNumber : -1,
      },
      children: node.children?.slice(0, 20_000),
    };
  });
  const ids = new Set(nodes.map((n) => n.id));
  for (const node of nodes) node.children = node.children?.filter((id) => ids.has(id));
  // Preserve timeline gaps for omitted nodes instead of making later samples appear earlier.
  const samples: number[] = [],
    timeDeltas: number[] = [];
  let delta = 0;
  for (let i = 0; i < Math.min(profile.samples?.length ?? 0, 30_000); i++) {
    delta += profile.timeDeltas?.[i] ?? 0;
    if (ids.has(profile.samples![i])) {
      samples.push(profile.samples![i]);
      timeDeltas.push(delta);
      delta = 0;
    }
  }
  return {
    nodes,
    startTime: profile.startTime,
    endTime: profile.endTime,
    samples,
    timeDeltas,
    truncated:
      nodes.length < profile.nodes.length || samples.length < (profile.samples?.length ?? 0),
  };
}
