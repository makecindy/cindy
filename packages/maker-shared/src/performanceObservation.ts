/** Collection-only contract. No runtime/platform dependencies or performance verdicts. */
export const PERFORMANCE_OBSERVATION_SCHEMA_VERSION = 'collection-v1' as const;
export type PerformanceCapabilityId = `D${'01'|'02'|'03'|'04'|'05'|'06'|'07'|'08'|'09'|'10'|'11'|'12'|'13'|'14'|'15'}`;
export const PERFORMANCE_OBSERVATION_UNITS = ['ms', 'bytes', 'count', 'us', 'percent-one-core', 'ratio', 'hz'] as const;
export type ObservationUnit = typeof PERFORMANCE_OBSERVATION_UNITS[number];
export type ObservationStatus = 'collected' | 'unsupported' | 'not-triggered' | 'unavailable' | 'dropped' | 'invalid' | 'estimated';
export interface PerformanceMeasurement {
  name: string;
  value: number | null;
  unit: ObservationUnit;
  status: ObservationStatus;
  missingReason?: string;
  intervalMs?: number;
}
export interface PerformanceObservation {
  schemaVersion: typeof PERFORMANCE_OBSERVATION_SCHEMA_VERSION;
  eventName: string;
  capability: PerformanceCapabilityId;
  source: string;
  processInstanceId: string;
  processRole: string;
  clockDomain: string;
  monotonicMs: number;
  wallClockAnchor: { unixMs: number; monotonicMs: number; uncertaintyMs: number | null };
  runId?: string;
  scenarioId?: string;
  operationId?: string;
  attemptId?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  platform?: string;
  route?: string;
  buildId?: string;
  sequence?: number;
  /** Counter owner + lifetime. Independent producers sharing a process must differ. */
  sequenceScope?: string;
  measurements: PerformanceMeasurement[];
  /** Caller owns an explicit per-event allowlist. No body, paths, credentials or base64. */
  attributes?: Record<string, string | number | boolean | null>;
  quality: { status: ObservationStatus; missingReason?: string; dropped?: number; tier: 'fixture' | 'real-path' | 'package' | 'platform' };
}
export type PerformanceObservationSink = (event: PerformanceObservation) => void;
export interface PerformanceCollectorManifest {
  schemaVersion: typeof PERFORMANCE_OBSERVATION_SCHEMA_VERSION;
  collectorId: string;
  buildId: string | null;
  platform: string;
  sourceImplemented: boolean;
  packageIncluded: boolean | null;
  capabilities: Array<{ capability: PerformanceCapabilityId; supported: boolean | null; missingReason?: string }>;
}
/** Invalid input is a collection issue, never a product health verdict. */
export function validatePerformanceObservation(input: unknown): string[] {
  if (!input || typeof input !== 'object') return ['event:not-object'];
  const e = input as Partial<PerformanceObservation>;
  const errors: string[] = [];
  if (e.schemaVersion !== PERFORMANCE_OBSERVATION_SCHEMA_VERSION) errors.push('schemaVersion');
  for (const key of ['eventName','source','processInstanceId','processRole','clockDomain'] as const)
    if (typeof e[key] !== 'string' || !e[key]?.length) errors.push(key);
  if (!/^D(0[1-9]|1[0-5])$/.test(e.capability ?? '')) errors.push('capability');
  if (!Number.isFinite(e.monotonicMs) || e.monotonicMs! < 0) errors.push('monotonicMs');
  if (!e.wallClockAnchor || !Number.isFinite(e.wallClockAnchor.unixMs) || !Number.isFinite(e.wallClockAnchor.monotonicMs)) errors.push('wallClockAnchor');
  if (e.wallClockAnchor && e.wallClockAnchor.uncertaintyMs !== null && (!Number.isFinite(e.wallClockAnchor.uncertaintyMs) || e.wallClockAnchor.uncertaintyMs < 0)) errors.push('wallClockAnchor.uncertaintyMs');
  if (e.sequence !== undefined && (!Number.isSafeInteger(e.sequence) || e.sequence < 0)) errors.push('sequence');
  for (const key of ['runId','scenarioId','operationId','attemptId','traceId','spanId','parentSpanId','platform','route','buildId','sequenceScope'] as const)
    if (e[key] !== undefined && (typeof e[key] !== 'string' || !e[key]?.length)) errors.push(key);
  if (e.quality?.dropped !== undefined && (!Number.isSafeInteger(e.quality.dropped) || e.quality.dropped < 0)) errors.push('quality.dropped');
  if (e.attributes !== undefined) {
    if (!e.attributes || typeof e.attributes !== 'object' || Array.isArray(e.attributes)) errors.push('attributes');
    else for (const [key,value] of Object.entries(e.attributes))
      if (value !== null && !['string','number','boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value)) errors.push(`attributes.${key}`);
  }
  if (!e.quality || !['fixture','real-path','package','platform'].includes(e.quality.tier)) errors.push('quality.tier');
  const statuses = ['collected','unsupported','not-triggered','unavailable','dropped','invalid','estimated'];
  if (!statuses.includes(e.quality?.status ?? '')) errors.push('quality.status');
  if (e.quality && !['collected','estimated'].includes(e.quality.status) && !e.quality.missingReason) errors.push('quality.missingReason');
  if (!Array.isArray(e.measurements)) errors.push('measurements');
  else for (const m of e.measurements) {
    if (!m || typeof m.name !== 'string' || !m.name) { errors.push('measurement.name'); continue; }
    if (!(PERFORMANCE_OBSERVATION_UNITS as readonly string[]).includes(m.unit)) errors.push(`${m.name}:unit`);
    if (!statuses.includes(m.status)) errors.push(`${m.name}:status`);
    if (['collected','estimated'].includes(m.status)) {
      if (typeof m.value !== 'number' || !Number.isFinite(m.value) || m.value < 0) errors.push(`${m.name}:value`);
    } else if (m.value !== null || !m.missingReason) errors.push(`${m.name}:missingReason`);
    if (m.intervalMs !== undefined && (!Number.isFinite(m.intervalMs) || m.intervalMs < 0)) errors.push(`${m.name}:intervalMs`);
  }
  return errors;
}
/** Never allow an optional observer to alter the observed operation. */
export function emitPerformanceObservation(sink: PerformanceObservationSink | undefined, event: PerformanceObservation): void {
  try { sink?.(event); } catch { /* The owning collector records its own failures. */ }
}
