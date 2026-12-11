export function managedAuthRetryEpoch(started: number, beforeCommit: number | null, now: number): number {
  return beforeCommit === started && now === beforeCommit + 1 ? now : started;
}
