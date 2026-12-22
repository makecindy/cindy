let mutationSequence = 0;
const activeMutations = new Map<string, number>();
const inflightBackfills = new Map<string, Promise<void>>();

export function deviceDirectoryMutationGeneration(): number {
  return mutationSequence;
}

export function hasActiveDeviceDirectoryMutation(deviceId: string): boolean {
  return (activeMutations.get(deviceId) ?? 0) > 0;
}

export function beginDeviceDirectoryMutation(deviceId: string): () => void {
  mutationSequence += 1;
  activeMutations.set(deviceId, (activeMutations.get(deviceId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    mutationSequence += 1;
    const count = (activeMutations.get(deviceId) ?? 1) - 1;
    if (count <= 0) activeMutations.delete(deviceId);
    else activeMutations.set(deviceId, count);
  };
}

export function trackDeviceDirectoryBackfill(deviceId: string, request: Promise<unknown>): void {
  const previous = inflightBackfills.get(deviceId);
  const settled = request.then(() => undefined, () => undefined);
  const chained = previous ? previous.then(() => settled, () => settled) : settled;
  inflightBackfills.set(deviceId, chained);
  void chained.finally(() => {
    if (inflightBackfills.get(deviceId) === chained) inflightBackfills.delete(deviceId);
  });
}

export async function waitForDeviceDirectoryBackfill(deviceId: string): Promise<void> {
  const pending = inflightBackfills.get(deviceId);
  if (pending) await pending;
}
