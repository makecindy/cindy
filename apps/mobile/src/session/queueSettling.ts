export interface QueueSettlingInput<T extends { clientId: string }> {
  previous: readonly T[];
  current: readonly T[];
  previousSteeringClientIds: ReadonlySet<string>;
  currentSteeringClientIds: ReadonlySet<string>;
  hiddenClientIds: ReadonlySet<string>;
  locallyRemovedClientIds: ReadonlySet<string>;
}

export function computeVanishedQueueItems<T extends { clientId: string }>(
  input: QueueSettlingInput<T>,
): T[] {
  const currentIds = new Set(input.current.map((item) => item.clientId));
  let vanishedPrefixEnd = 0;
  while (
    vanishedPrefixEnd < input.previous.length
    && !currentIds.has(input.previous[vanishedPrefixEnd].clientId)
  ) {
    vanishedPrefixEnd++;
  }
  return input.previous.filter((item, index) => !currentIds.has(item.clientId)
    && (
      index < vanishedPrefixEnd
      || input.previousSteeringClientIds.has(item.clientId)
      || input.currentSteeringClientIds.has(item.clientId)
    )
    && !input.hiddenClientIds.has(item.clientId)
    && !input.locallyRemovedClientIds.has(item.clientId));
}

export function mergeSettlingItems<T extends { clientId: string }>(
  settled: readonly T[],
  derived: readonly T[],
): readonly T[] {
  if (derived.length === 0) return settled;
  const known = new Set(settled.map((item) => item.clientId));
  const extra = derived.filter((item) => !known.has(item.clientId));
  return extra.length === 0 ? settled : [...settled, ...extra];
}

export function settleEnqueueResult<T extends { clientId: string }>(
  current: readonly T[], queued: T, accepted: boolean, input: QueueSettlingInput<T>,
): readonly T[] {
  if (!accepted) return current.filter((item) => item.clientId !== queued.clientId);
  const vanished = computeVanishedQueueItems(input).filter((item) => item.clientId === queued.clientId);
  return mergeSettlingItems(current, vanished);
}
