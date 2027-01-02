let activeShared = 0;
let pendingExclusive = 0;
let exclusiveActive = false;
const sharedWaiters: Array<() => void> = [];
const exclusiveWaiters: Array<() => void> = [];
const stagedBlobRefCounts = new Map<string, number>();

export function retainStagedBlobHash(hash: string): () => void {
  stagedBlobRefCounts.set(hash, (stagedBlobRefCounts.get(hash) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (stagedBlobRefCounts.get(hash) ?? 0) - 1;
    if (next > 0) stagedBlobRefCounts.set(hash, next);
    else stagedBlobRefCounts.delete(hash);
  };
}

export function isStagedBlobHashRetained(hash: string): boolean {
  return (stagedBlobRefCounts.get(hash) ?? 0) > 0;
}

function notifyWaiters(): void {
  if (exclusiveActive) return;
  if (exclusiveWaiters.length > 0) {
    if (activeShared === 0) {
      exclusiveActive = true;
      exclusiveWaiters.shift()!();
    }
    return;
  }
  while (sharedWaiters.length > 0) {
    activeShared++;
    sharedWaiters.shift()!();
  }
}

export async function withBlobIngestShared<T>(work: () => Promise<T>): Promise<T> {
  if (exclusiveActive || pendingExclusive > 0) {
    await new Promise<void>((resolve) => {
      sharedWaiters.push(resolve);
    });
  } else {
    activeShared++;
  }
  try {
    return await work();
  } finally {
    activeShared--;
    notifyWaiters();
  }
}

export async function withBlobDeleteExclusive<T>(work: () => Promise<T>): Promise<T> {
  pendingExclusive++;
  if (exclusiveActive || activeShared > 0) {
    await new Promise<void>((resolve) => {
      exclusiveWaiters.push(resolve);
    });
  } else {
    exclusiveActive = true;
  }
  try {
    return await work();
  } finally {
    exclusiveActive = false;
    pendingExclusive--;
    notifyWaiters();
  }
}
