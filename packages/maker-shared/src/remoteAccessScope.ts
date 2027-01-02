let clock = 0;
let everyAccessEndedAt = 0;
let latestAccessEndedAt = 0;
const accessEndedAt = new Map<string, number>();
const failureTargets = new WeakMap<object, Set<string>>();

export function endRemoteAccess(target: string): void {
  clock += 1;
  latestAccessEndedAt = clock;
  accessEndedAt.set(target, clock);
}

export function endEveryRemoteAccess(): void {
  clock += 1;
  latestAccessEndedAt = clock;
  everyAccessEndedAt = clock;
  accessEndedAt.clear();
}

export function noteRemoteFailureTargets(error: unknown, targets: readonly string[]): void {
  if (typeof error !== 'object' || error === null) return;
  const noted = failureTargets.get(error) ?? new Set<string>();
  for (const target of targets) noted.add(target);
  failureTargets.set(error, noted);
}

function targetsOfFailure(error: unknown): ReadonlySet<string> | undefined {
  const visited = new Set<object>();
  for (let entry = error; typeof entry === 'object' && entry !== null && !visited.has(entry);
    entry = (entry as { cause?: unknown }).cause) {
    visited.add(entry);
    const targets = failureTargets.get(entry);
    if (targets) return targets;
  }
  return undefined;
}

export function captureRemoteAccess(): (error: unknown) => boolean {
  const startedAt = clock;
  return (error) => {
    if (everyAccessEndedAt > startedAt) return false;
    const targets = targetsOfFailure(error);
    if (!targets) return latestAccessEndedAt <= startedAt;
    return [...targets].every(target => (accessEndedAt.get(target) ?? 0) <= startedAt);
  };
}
