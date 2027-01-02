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

const SCOPED_SESSION_CTX_UNWRAP = Symbol('lizi.scopedSessionContextUnwrap');

export function createScopedSessionContextProxy<T extends object>(
  scopedStorage: AsyncLocalStorage<T>,
  fallback: T,
): T {
  const current = (): T => scopedStorage.getStore() ?? fallback;
  return new Proxy({} as T, {
    get(_target, prop) {
      if (prop === SCOPED_SESSION_CTX_UNWRAP) return current;
      const cur = current();
      const value = Reflect.get(cur, prop, cur);
      return typeof value === 'function' ? value.bind(cur) : value;
    },
    has(_target, prop) {
      return Reflect.has(current(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(current());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(current(), prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
  });
}

function unwrapScopedSessionContext<T extends LiziMcpSessionContext>(ctx: T): T {
  const getter = (ctx as unknown as Record<symbol, (() => T) | undefined>)[SCOPED_SESSION_CTX_UNWRAP];
  return typeof getter === 'function' ? getter() : ctx;
}

function withoutSessionAttribution<T extends LiziMcpSessionContext>(fallback: T): T {
  return {
    ...fallback,
    providerId: undefined,
    workingDir: '',
    sessionId: undefined,
    sessionInstanceId: undefined,
    remoteHostId: undefined,
    memoryProjectOnly: undefined,
    isMemoryAccessAllowed: undefined,
    vendorOptions: undefined,
    hostCaller: undefined,
    systemGhostRosterPrompt: undefined,
  };
}

export function resolveLiziMcpSessionContext<T extends LiziMcpSessionContext>(
  fallback: T,
): T {
  const concrete = unwrapScopedSessionContext(fallback);
  if (concrete.getSessionContext) {
    return (concrete.getSessionContext() as T | undefined) ?? withoutSessionAttribution(concrete);
  }

  if (
    concrete.sessionId ||
    concrete.hostCaller ||
    concrete.sessionInstanceId ||
    concrete.workingDir ||
    concrete.remoteHostId ||
    (concrete.vendorOptions && Object.keys(concrete.vendorOptions).length > 0)
  ) {
    return concrete;
  }
  return (storage.getStore() as T | undefined) ?? concrete;
}
