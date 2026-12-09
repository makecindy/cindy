import { AsyncLocalStorage } from 'node:async_hooks';

import type { LiziMcpSessionContext } from './types.js';

const storage = new AsyncLocalStorage<LiziMcpSessionContext>();

export function runWithLiziMcpSessionContext<T>(
  ctx: LiziMcpSessionContext,
  fn: () => T,
): T {
  return storage.run(ctx, fn);
}

export function getLiziMcpSessionContext(): LiziMcpSessionContext | undefined {
  return storage.getStore();
}

function withoutSessionAttribution<T extends LiziMcpSessionContext>(fallback: T): T {
  return {
    ...fallback,
    workingDir: '',
    sessionId: undefined,
    sessionInstanceId: undefined,
    remoteHostId: undefined,
    vendorOptions: undefined,
    hostCaller: undefined,
  };
}

export function resolveLiziMcpSessionContext<T extends LiziMcpSessionContext>(
  fallback: T,
): T {
  if (fallback.getSessionContext) {
    return (fallback.getSessionContext() as T | undefined) ?? withoutSessionAttribution(fallback);
  }

  if (
    fallback.sessionId ||
    fallback.hostCaller ||
    fallback.sessionInstanceId ||
    fallback.workingDir ||
    fallback.remoteHostId ||
    (fallback.vendorOptions && Object.keys(fallback.vendorOptions).length > 0)
  ) {
    return fallback;
  }
  return (storage.getStore() as T | undefined) ?? fallback;
}
