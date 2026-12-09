export interface DataOwnerPushStamp {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
}

export function isDataOwnerPushStamp(value: unknown): value is DataOwnerPushStamp {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as { dataOwnerId?: unknown; ownerGeneration?: unknown };
  return (
    (candidate.dataOwnerId === null || typeof candidate.dataOwnerId === 'string') &&
    typeof candidate.ownerGeneration === 'number' &&
    Number.isInteger(candidate.ownerGeneration) &&
    candidate.ownerGeneration >= 0
  );
}
