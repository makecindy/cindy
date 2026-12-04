import { rendererPerformanceCatalog } from '@cindy/maker-shared/performance-renderer';
import type { CatalogMeasurement, PerformancePointDefinition } from '@cindy/maker-shared/performance-sdk';
import type { RendererCollectionEvent } from '../../shared/performanceTrace';
import { parsePerformanceReplyReceipt } from '../../shared/performanceReplyReceipt';
import { collectionEnabled, collectionFingerprint, collectionIdentity, metric, observeCollection, withCollectionScope, captureCollectionScope, type CollectionScope } from './collection-context';

const streamIdentities = new Map<string, {at:number;sessionFingerprint:string;messageFingerprint:string}>();
// Bounded replay protection for IPC retries. Readers must also deduplicate canonical
// copies by producer + operation window + sequence; eviction is not proof of loss.
const receivedSequences = new Set<string>();
const rendererPoints:Readonly<Record<string,Pick<PerformancePointDefinition,'capability'|'module'|'measurements'|'essential'>>> = rendererPerformanceCatalog;
/** No free-form attributes cross this IPC boundary. Text, paths and unknown keys are discarded. */
export function recordRendererCollection(senderId: number, pid: number, raw: unknown, resolveScope?: (windowId: unknown) => CollectionScope | undefined): void {
  if (!Array.isArray(raw) || raw.length > 64) return;
  for (const value of raw) {
    const e = value as RendererCollectionEvent;
    if (!e || !rendererPoints[e.name]) continue;
    const point=rendererPoints[e.name];
    if (!(point.essential ? collectionEnabled() : collectionEnabled(point.capability,point.module))) continue;
    if (typeof e.hidden !== 'boolean' || !Number.isFinite(e.origin) || !Number.isFinite(e.at) || e.at < 0) continue;
    if (Number.isSafeInteger(e.sequence) && e.sequence! > 0) {
      const windowKey = typeof e.collectionWindowId === 'string' && e.collectionWindowId.length <= 128 ? e.collectionWindowId : null;
      const key = JSON.stringify([collectionIdentity(), senderId, e.origin, windowKey, e.sequence]);
      if (receivedSequences.has(key)) continue;
      receivedSequences.add(key);
      if (receivedSequences.size > 8192) receivedSequences.delete(receivedSequences.values().next().value!);
    }
    const measurements: ReturnType<typeof metric>[] = [];
    const packet=e as unknown as Record<string,unknown>;
    for (const [key, field] of Object.entries(point.measurements) as Array<[string,CatalogMeasurement]>) {
      // Only explicit transport aliases may be read from an untrusted packet. Native-derived
      // metrics (GC/Oilpan/render) have no aliases and cannot be forged by Renderer.
      const alias=field.aliases?.find(name=>packet[name]!==undefined);if(!alias)continue;
      const value=packet[alias];if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>1e12)continue;
      measurements.push(metric(key,value,field.unit));
    }
    if (e.name === 'db.delivery') measurements.push(metric('render', null, 'ms', 'exact-result-row-commit-not-yet-observed'));
    // Endpoint increments, never caller-provided totals. recv is a nonempty text
    // delta, store follows successful dispatch, commit consumes one parsed layout.
    if (e.name === 'stream.recv') measurements.push(metric('textDeltaCount', 1, 'count'));
    if (e.name === 'stream.store') measurements.push(metric('flushCount', 1, 'count'));
    if (e.name === 'stream.commit') measurements.push(metric('commitCount', 1, 'count'));
    if (e.name === 'stream.dom-proxy') measurements.push(metric('visibilityDelay', null, 'ms', 'no-public-physical-presentation-feedback'));
    if (e.name === 'renderer.resource') measurements.push(metric('oilpan', null, 'bytes', 'no-public-electron-oilpan-api'),
      metric('rendererGcPause', null, 'ms', 'no-public-renderer-gc-observer'),
      ...(e.size === undefined ? [metric('jsUsed', null, 'bytes', 'performance-memory-unavailable')] : []));
    const operationId = typeof e.operationId === 'string' && /^(?:input|stream|db):[0-9]{10,16}:[0-9]{1,12}$/.test(e.operationId) ? e.operationId : undefined;
    const identityKey = `${senderId}:${e.origin}:${operationId}`;
    if (e.name === 'stream.recv' && operationId && parsePerformanceReplyReceipt({stage:'ingress',sessionId:e.sessionId,persistId:e.persistId})) {
      const now = performance.now();
      for (const [key,value] of streamIdentities) if (now-value.at>120_000) streamIdentities.delete(key);
      if (!streamIdentities.has(identityKey) && streamIdentities.size>=512) streamIdentities.delete(streamIdentities.keys().next().value!);
      streamIdentities.set(identityKey,{at:now,sessionFingerprint:collectionFingerprint(e.sessionId!),messageFingerprint:collectionFingerprint(e.persistId!)});
    }
    const identity = streamIdentities.get(identityKey);
    const resolved=resolveScope?.(e.collectionWindowId);
    const scope=resolved??(e.collectionWindowId!==undefined?{...captureCollectionScope(),scenarioId:undefined,windowId:'unattributed'}:undefined);
    const emit=()=>observeCollection(e.name, point.capability, measurements,
      { windowScopeReason: resolved ? null : e.collectionWindowId!==undefined?'unknown-or-unregistered-window':'legacy-producer-no-window', boundary: e.name === 'db.result-accepted' ? 'accepted-exact-query-result-not-dom-commit' : e.name === 'db.delivery' ? 'ipc-invoke-roundtrip-not-one-way-delivery' : e.name === 'db.render-proxy' ? 'exact-result-row-visible-layout-not-physical-display' : null, pid, hidden: e.hidden, composing: e.composing === true, animation: e.animation === true, wholeDocument: e.wholeDocument === true,
        sessionFingerprint: identity?.sessionFingerprint ?? null, messageFingerprint: identity?.messageFingerprint ?? null, fingerprintDomain: collectionIdentity(),
        streamIdentityReason: identity ? null : 'no-validated-ingress-identity', physicalDisplay: false, terminal: e.terminal === true, producerId: `renderer:${senderId}:${e.origin}`, sequenceScope: 'producer', sequenceReason: Number.isSafeInteger(e.sequence) && e.sequence! > 0 ? null : 'renderer-did-not-supply-sequence', clockCalibration: 'uncalibrated-renderer-origin', identityReason: operationId ? null : 'no-correlated-identity', rangeUnit: 'utf16-code-units' }, { processInstanceId: `renderer:${senderId}:${e.origin}`, processRole: 'renderer',
        clockDomain: `renderer:${senderId}:${e.origin}`, monotonicMs: e.at,
        sequence: Number.isSafeInteger(e.sequence) && e.sequence! > 0 ? e.sequence : undefined,
        wallClockAnchor: { unixMs: e.origin, monotonicMs: 0, uncertaintyMs: null }, operationId });
    if(scope)withCollectionScope(scope,emit);else emit();
  }
}
