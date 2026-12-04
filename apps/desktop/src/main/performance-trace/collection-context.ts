import { createPerformanceSdk, collectionMeasurement, resolveCollectionPolicy, collectionEnabled as policyEnabled, type CollectionOverrides, type EffectiveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';
import { performanceCatalog } from '@cindy/maker-shared/performance-catalog';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, createHmac, randomBytes } from 'node:crypto';
import type { PerformanceObservation, PerformanceObservationSink, PerformanceMeasurement, PerformanceCapabilityId } from '@cindy/maker-shared/performance-observation';

const instance = randomUUID();
const key = randomBytes(32);
const anchor = { unixMs: Date.now(), monotonicMs: performance.now(), uncertaintyMs: null };
let sink: PerformanceObservationSink | undefined;
let sequence = 0;
const capturedPolicyKey=Symbol('desktop.collection-policy');
const policyStorage=new AsyncLocalStorage<EffectiveCollectionPolicy>();
let policy = resolveCollectionPolicy({defaultEnabled:true,environment:process.env});
// Production is strict. Tests/custom hosts must explicitly opt into their extension boundary.
let compatibility: 'strict' | 'fixture-custom' = 'strict';
let sdk = createPerformanceSdk({catalog:performanceCatalog,policy:()=>policyStorage.getStore()??policy,sink:event=>sink?.(event),unknown:'reject'});
export const collectionCompatibility = () => compatibility;
export function configureCollectionPolicy(host?:CollectionOverrides): EffectiveCollectionPolicy {
  policy=resolveCollectionPolicy({defaultEnabled:true,host,environment:process.env});return policy;
}
export const collectionPolicy = () => policy;
export const collectionDiagnostics = () => sdk.diagnostics();
export const collectionRejections = () => sdk.rejectionDiagnostics();
export interface CollectionScope { [capturedPolicyKey]?:EffectiveCollectionPolicy; runId?: string; scenarioId?: string; buildId?: string; windowId: string }
const scopeStorage = new AsyncLocalStorage<CollectionScope>();
let activeScope: CollectionScope | undefined;
const scopeListeners = new Set<(scope: CollectionScope) => void>();
export function setCollectionScope(scope: CollectionScope): void {
  activeScope = Object.freeze({...scope});
  for (const listener of scopeListeners) { try { listener(activeScope); } catch { /* Observers cannot interrupt a scope switch. */ } }
}
export function onCollectionScope(listener: (scope: CollectionScope) => void): () => void {
  scopeListeners.add(listener); listener(captureCollectionScope()); return () => { scopeListeners.delete(listener); };
}
export function captureCollectionScope(): CollectionScope { const scope=scopeStorage.getStore() ?? activeScope ?? {...environmentContext(),windowId:'startup'}; return {...scope,[capturedPolicyKey]:policyStorage.getStore()??policy}; }
export function withCollectionScope<T>(scope: CollectionScope, fn:()=>T): T { return policyStorage.run(scope[capturedPolicyKey]??policyStorage.getStore()??policy,()=>scopeStorage.run(scope,fn)); }
export function collectionRunContext(): Pick<PerformanceObservation, 'runId' | 'scenarioId' | 'buildId'> {
  const {runId,scenarioId,buildId}=captureCollectionScope();return {runId,scenarioId,buildId};
}
function environmentContext(): Pick<PerformanceObservation, 'runId' | 'scenarioId' | 'buildId'> {
  const safe = (value: string | undefined) => value && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) ? value : undefined;
  return { runId: safe(process.env.CINDY_PERFORMANCE_RUN_ID), scenarioId: safe(process.env.CINDY_PERFORMANCE_SCENARIO_ID), buildId: safe(process.env.CINDY_PERFORMANCE_BUILD_ID) };
}
export function setCollectionSink(next: PerformanceObservationSink | undefined, options: {allowCustomPoints?:boolean} = {}): void {
  sink=next;compatibility=options.allowCustomPoints?'fixture-custom':'strict';
  sdk=createPerformanceSdk({catalog:performanceCatalog,policy:()=>policyStorage.getStore()??policy,sink:event=>sink?.(event),unknown:options.allowCustomPoints?'compatibility':'reject'});
}
export function collectionEnabled(capability?:PerformanceCapabilityId,module='desktop.legacy'): boolean { return !!sink && (capability ? policyEnabled(policyStorage.getStore()??policy,{capability,module}) : (policyStorage.getStore()??policy).enabled); }
/** Run-scoped keyed identity; never persist SQL, user paths or business identifiers. */
export function collectionFingerprint(value: string): string { return createHmac('sha256', key).update(value).digest('hex'); }
/** Bootstrap-only ephemeral key; never serialize this configuration. */
export function collectionFingerprintConfig() { return { fingerprintKey: key, fingerprintDomain: instance }; }
export function collectionIdentity(): string { return instance; }
export function metric(name: string, value: number | undefined | null, unit: PerformanceMeasurement['unit'], reason = 'api-unavailable'): PerformanceMeasurement {
  return collectionMeasurement(name,value,unit,{missingReason:reason});
}
export function observeCollection(eventName: string, capability: PerformanceCapabilityId, measurements: PerformanceMeasurement[] = [], attributes: PerformanceObservation['attributes'] = {}, extra: Partial<PerformanceObservation> = {}): void {
  observeCollectionLazy(eventName,capability,()=>({measurements,attributes,extra}));
}
/** Costs, clocks and fingerprints are evaluated only after shared policy admits this point. */
export function observeCollectionLazy(eventName: string, capability: PerformanceCapabilityId,
  build: () => { measurements?: PerformanceMeasurement[]; attributes?: PerformanceObservation['attributes']; extra?: Partial<PerformanceObservation> }): void {
  if (!sink) return;
  sdk.emit(eventName,()=>{
    const {measurements=[],attributes={},extra={}}=build();
    return {schemaVersion:'collection-v1',eventName,capability,source:'desktop',processInstanceId:instance,processRole:'main',
      clockDomain:`monotonic:${instance}`,monotonicMs:performance.now(),wallClockAnchor:anchor,platform:process.platform,
      sequence:extra.processRole==='renderer'?extra.sequence:++sequence,measurements,
      attributes:{producerId:`desktop-main:${instance}`,sequenceScope:'producer',clockCalibration:'uncalibrated-local-anchor',operationWindowId:captureCollectionScope().windowId,...attributes},
      quality:{status:'collected',tier:'real-path'},...collectionRunContext(),...extra};
  });
}
