let busy = false;
const waiting = new Set<() => void>();

export class MobileImageWorkCancelledError extends Error {
  constructor() {
    super('Image processing cancelled');
    this.name = 'AbortError';
  }
}

async function acquire(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new MobileImageWorkCancelledError();
  if (!busy) {
    busy = true;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const start = () => {
      waiting.delete(start);
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = () => {
      waiting.delete(start);
      reject(new MobileImageWorkCancelledError());
    };
    waiting.add(start);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

export async function deleteGeneratedImage(uri: string | undefined, original: string): Promise<void> {
  if (!uri?.startsWith('file://') || uri === original) return;
  try {
    const { deleteAsync } = await import('expo-file-system/legacy');
    await deleteAsync(uri, { idempotent: true });
  } catch {
  }
}

export async function runMobileImageWork<T extends string | { uri: string }>(
  original: string,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (process.env.EXPO_OS !== 'android') return work();
  await acquire(signal);
  let result: T;
  try {
    if (signal?.aborted) throw new MobileImageWorkCancelledError();
    result = await work();
  } finally {
    const next = waiting.values().next().value;
    if (next) next();
    else busy = false;
  }
  if (signal?.aborted) {
    await deleteGeneratedImage(typeof result === 'string' ? result : result.uri, original);
    throw new MobileImageWorkCancelledError();
  }
  return result;
}
