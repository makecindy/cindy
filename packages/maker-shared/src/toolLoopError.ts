export type ToolLoopErrorKind = 'consecutive' | 'pingpong' | 'rotation' | 'contract';

export interface ToolLoopErrorDetails {
  kind: ToolLoopErrorKind;
  count: number;
}

export function parseToolLoopErrorDetails(value: unknown): ToolLoopErrorDetails | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { kind?: unknown; count?: unknown };
  const kind = raw.kind;
  const count = raw.count;
  if (
    kind !== 'consecutive' &&
    kind !== 'pingpong' &&
    kind !== 'rotation' &&
    kind !== 'contract'
  ) {
    return undefined;
  }
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 100_000) {
    return undefined;
  }
  return { kind, count };
}
