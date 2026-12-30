export const METADATA_SCOPE_CHANGED_MESSAGE = 'Metadata scope changed';

export type MetadataScopeChange =
  | 'SESSION_BOUNDARY'
  | 'OWNER'
  | 'ENDPOINT'
  | 'ALL_TARGETS'
  | 'TARGET_FENCE'
  | 'LOCAL_PRECONDITION'
  | 'SOURCE'
  | 'NONE_DETECTED'
  | 'UNKNOWN';

const changes = new WeakMap<object, MetadataScopeChange>();

export function noteMetadataScopeChange(error: object, change: MetadataScopeChange): void {
  changes.set(error, change);
}

export function metadataScopeChangeOf(error: unknown): MetadataScopeChange {
  return (error && typeof error === 'object' ? changes.get(error) : undefined) ?? 'UNKNOWN';
}
