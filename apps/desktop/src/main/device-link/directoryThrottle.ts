interface DirectoryRetryEntry {
  retryAtMs: number;
  recordedSeq: number;
}

const directoryRetryByScope = new Map<string, DirectoryRetryEntry>();

let retryRecordSequence = 0;

let ownerSource: () => string = () => '';

export function setDirectoryThrottleOwnerSource(source: () => string): void {
  ownerSource = source;
}

export function directoryThrottleMembershipOf(scopeKey: string): string {
  const cut = scopeKey.lastIndexOf(':');
  return cut === -1 ? scopeKey : scopeKey.slice(0, cut);
}

export function currentDirectoryThrottleOwner(): string {
  return directoryThrottleMembershipOf(ownerSource());
}

export function currentDirectoryRetrySequence(): number {
  return retryRecordSequence;
}

function directoryScopeKey(owner: string, relay: string): string {
  return JSON.stringify([owner, relay]);
}

export function directoryRetryDeadline(owner: string, relay: string): number {
  const key = directoryScopeKey(owner, relay);
  const entry = directoryRetryByScope.get(key);
  if (!entry) return 0;
  if (entry.retryAtMs <= Date.now()) {
    directoryRetryByScope.delete(key);
    return 0;
  }
  return entry.retryAtMs;
}

export function recordDirectoryRetryDeadline(owner: string, relay: string, retryAtMs: number): void {
  const key = directoryScopeKey(owner, relay);
  const known = directoryRetryByScope.get(key);
  if (known && known.retryAtMs >= retryAtMs) return;
  retryRecordSequence += 1;
  directoryRetryByScope.set(key, { retryAtMs, recordedSeq: retryRecordSequence });
  pruneExpiredDirectoryRetryDeadlines();
}

export function clearDirectoryRetryDeadline(owner: string, relay: string, issuedSeq?: number): void {
  const key = directoryScopeKey(owner, relay);
  if (issuedSeq === undefined) {
    directoryRetryByScope.delete(key);
    return;
  }
  const entry = directoryRetryByScope.get(key);
  if (!entry) return;
  if (entry.recordedSeq <= issuedSeq) directoryRetryByScope.delete(key);
}

function pruneExpiredDirectoryRetryDeadlines(): void {
  if (directoryRetryByScope.size <= 16) return;
  const now = Date.now();
  for (const [key, entry] of directoryRetryByScope) {
    if (entry.retryAtMs <= now) directoryRetryByScope.delete(key);
  }
}

export function __resetDirectoryThrottleForTests(): void {
  directoryRetryByScope.clear();
}
