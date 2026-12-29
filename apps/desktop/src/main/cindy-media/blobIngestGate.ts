let activeShared = 0;
let pendingExclusive = 0;
let exclusiveActive = false;
const sharedWaiters: Array<() => void> = [];
const exclusiveWaiters: Array<() => void> = [];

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
