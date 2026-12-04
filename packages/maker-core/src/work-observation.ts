import { engineObservationEnabled, observationFingerprint, observationFingerprintDomain, observeEngineEvent,
  observeEngineSpan, observedMeasurement } from './observability.js';
const previousReads = new Map<string, string>();

/** Observe only the work the caller already performs; never reads or probes on its own. */
export function observeFileRead<T extends string | Uint8Array>(source: string, file: string, mode: 'sync' | 'async', task: () => T): T;
export function observeFileRead<T extends string | Uint8Array>(source: string, file: string, mode: 'sync' | 'async', task: () => Promise<T>): Promise<T>;
export function observeFileRead(source: string, file: string, mode: 'sync' | 'async', task: () => string | Uint8Array | Promise<string | Uint8Array>) {
  if (!engineObservationEnabled('filesystem.read')) return task();
  const identity = observationFingerprint(file);
  const finish = (value: string | Uint8Array) => {
    const contentFingerprint = observationFingerprint(value);
    const readKey = `${observationFingerprintDomain()}:${identity}`;
    const previous = previousReads.get(readKey);
    if (!previousReads.has(readKey) && previousReads.size >= 512) previousReads.delete(previousReads.keys().next().value!);
    previousReads.set(readKey, contentFingerprint);
    observeEngineEvent('filesystem.read', 'D12', source, { pathFingerprint: identity, mode,
      fingerprintDomain: observationFingerprintDomain(), byteBoundary: typeof value === 'string' ? 'decoded-utf8' : 'read-buffer',
      contentFingerprint, readCondition: previous === undefined ? 'first-observed' : previous === contentFingerprint ? 'unchanged-repeat' : 'changed-repeat',
      osCacheState: 'unknown' },
    [observedMeasurement('readBytes', typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength, 'bytes')]);
    return value;
  };
  return observeEngineSpan('filesystem.read', 'D12', source, () => {
    const result = task();
    return typeof result === 'object' && 'then' in result ? result.then(finish) : finish(result);
  }, { pathFingerprint: identity, mode });
}

export function observeSyncSpawn<T extends { pid?: number; status: number | null; stdout?: string | Uint8Array | null; stderr?: string | Uint8Array | null }>(
  source: string, task: () => T): T {
  if (!engineObservationEnabled('process.sync-result')) return task();
  return observeEngineSpan('process.sync-spawn', 'D12', source, () => {
    const result = task();
    const size = (value: string | Uint8Array | null | undefined) => typeof value === 'string' ? Buffer.byteLength(value) : value?.byteLength;
    observeEngineEvent('process.sync-result', 'D12', source, { pid: result.pid ?? null, exitCode: result.status,
      mode: 'sync-spawn', osBirthTime: 'unavailable' }, [observedMeasurement('stdoutBytes', size(result.stdout), 'bytes'),
      observedMeasurement('stderrBytes', size(result.stderr), 'bytes')]);
    return result;
  });
}

/** No text is persisted. Sources are physical input identities, not inferred from token totals. */
export function observePromptSource(source: string, identity: string, text: string, order?: number): void {
  if (!engineObservationEnabled('prompt.source')) return;
  observeEngineEvent('prompt.source', 'D09', 'prompt.assembly', { source,
    sourceFingerprint: observationFingerprint(identity), contentFingerprint: observationFingerprint(text),
    fingerprintDomain: observationFingerprintDomain(), order: order ?? null, boundary: 'assembly-input-not-final-wire',
    systemCacheHit: 'unknown' }, [observedMeasurement('utf8Bytes', Buffer.byteLength(text), 'bytes')]);
}
