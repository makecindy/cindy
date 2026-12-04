import { createHash } from 'node:crypto';
import { engineObservationEnabled, observeEngineEvent, observedMeasurement, type EngineObservationContext } from './observability.js';

/** Local symbols never cross JSON/device-link. This is evidence, not authorization. */
export const LOCAL_INPUT_PROVENANCE = Symbol('cindy.local-input-provenance');
export const LOCAL_BOUND_INPUT_PROVENANCE = Symbol('cindy.local-bound-input-provenance');
export interface LocalInputProvenance {
  readonly ownerSessionId: string;
  readonly sourceInputSha256: string | null;
  readonly preparedInputSha256: string | null;
}
export interface BoundInputProvenance extends LocalInputProvenance {
  readonly operationId: string;
  readonly attemptId: string;
}
const boundProofs = new WeakSet<object>();

function textHash(value: unknown): string | null {
  const text = typeof value === 'string' ? value
    : Array.isArray(value) && value.every(block => block?.type === 'text' && typeof block.text === 'string')
      ? value.map(block => block.text).join('\n') : null;
  return text === null ? null : createHash('sha256').update(text, 'utf8').digest('hex');
}

export function captureLocalInputSource(ownerSessionId: string, content: unknown): Readonly<Pick<LocalInputProvenance, 'ownerSessionId' | 'sourceInputSha256'>> | undefined {
  if (!engineObservationEnabled('request.input-dispatch')) return undefined;
  return Object.freeze({ ownerSessionId, sourceInputSha256: textHash(content) });
}

export function prepareLocalInputProvenance(source: ReturnType<typeof captureLocalInputSource>, content: unknown): LocalInputProvenance | undefined {
  return source ? Object.freeze({ ...source, preparedInputSha256: textHash(content) }) : undefined;
}

export function bindLocalInputProvenance(value: LocalInputProvenance | undefined, ownerSessionId: string,
  content: unknown, owner: EngineObservationContext): BoundInputProvenance | undefined {
  if (!engineObservationEnabled('request.input-dispatch', owner) || !value || value.ownerSessionId !== ownerSessionId
    || !/^[a-f\d]{64}$/.test(value.sourceInputSha256 ?? '')
    || !value.preparedInputSha256 || value.preparedInputSha256 !== textHash(content)
    || !owner.operationId || !owner.attemptId) return undefined;
  const bound = Object.freeze({ ownerSessionId, sourceInputSha256: value.sourceInputSha256,
    preparedInputSha256: value.preparedInputSha256, operationId: owner.operationId, attemptId: owner.attemptId });
  boundProofs.add(bound);
  return bound;
}

/** Exact SDK input boundary, not an HTTP body or inferred transcript suffix. */
export function observeClaudeInputDispatch(source: unknown, content: unknown, inputId: string | undefined,
  nativeSessionId: string | undefined, ownerSessionId: string | undefined, owner: EngineObservationContext,
  provenance?: BoundInputProvenance): void {
  if (!engineObservationEnabled('request.input-dispatch', owner)) return;
  try {
    const text = (value: unknown): string | null => typeof value === 'string' ? value
      : Array.isArray(value) && value.every(block => block?.type === 'text' && typeof block.text === 'string')
        ? value.map(block => block.text).join('\n') : null;
    const digest = (value: string | null | undefined) => typeof value === 'string'
      ? createHash('sha256').update(value, 'utf8').digest('hex') : null;
    const dispatched = text(content);
    const originalHash = provenance && boundProofs.has(provenance) && provenance.ownerSessionId === ownerSessionId
      && provenance.operationId === owner.operationId && provenance.attemptId === owner.attemptId
      && provenance.preparedInputSha256 === digest(text(source)) ? provenance.sourceInputSha256 : null;
    observeEngineEvent('request.input-dispatch', 'D06', 'claude.sdk-input', {
      engine: 'claude-code', boundary: 'sdk-accepted-user-input-not-http', ownerSessionId: ownerSessionId ?? null,
      sourceInputSha256: originalHash, dispatchedTextSha256: digest(dispatched),
      sourceInputMissingReason: originalHash === null ? 'local-provenance-unavailable-or-invalid' : null,
      nativeInputIdSha256: digest(inputId), nativeSessionIdSha256: digest(nativeSessionId),
    }, [observedMeasurement('dispatchedTextBytes', dispatched === null ? null : Buffer.byteLength(dispatched), 'bytes', 'non-text-sdk-input')], owner);
  } catch { /* Observation never changes SDK input, queue state or acceptance. */ }
}
