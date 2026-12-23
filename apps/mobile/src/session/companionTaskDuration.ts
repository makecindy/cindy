const SECOND_MS = 1000;
const MINUTE_MS = 60_000;

export function nextDurationTickDelayMs(elapsedMs: number): number {
  const bucketMs = elapsedMs < MINUTE_MS ? SECOND_MS : MINUTE_MS;
  return bucketMs - (elapsedMs % bucketMs);
}
