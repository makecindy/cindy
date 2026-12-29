import { addAbortListener } from 'node:events';

export async function waitForMediaCatalog(
  prepare: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const prepared = prepare().catch(() => undefined);
  if (!signal) {
    await prepared;
    return true;
  }
  const cancelled = Promise.withResolvers<false>();
  const subscription = addAbortListener(signal, () => cancelled.resolve(false));
  try {
    return await Promise.race([prepared.then(() => true as const), cancelled.promise]);
  } finally {
    subscription[Symbol.dispose]();
  }
}
