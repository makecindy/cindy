import { AsyncLocalStorage } from 'node:async_hooks';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { ApiFetchOptions } from '../serverApiClient.js';

export interface MarketScope {
  owner: string;
  holdGeneration: number | null;
  realm: string;
  serverRoot: string;
  document: string;
  revision?: string;
}

export interface MarketAuthority {
  scope(): MarketScope;
  assertCurrent(): void;
  assertReply?(): void;
  refresh?(check: () => void): Promise<boolean>;
}

export function captureMarketOperation(authority: MarketAuthority) {
  const original = { ...authority.scope() };
  const verify = (delivery: boolean) => {
    if (delivery && authority.assertReply) authority.assertReply();
    else authority.assertCurrent();
    const now = authority.scope();
    if (now.owner !== original.owner || (!delivery && now.holdGeneration !== original.holdGeneration) ||
        now.realm !== original.realm || now.serverRoot !== original.serverRoot ||
        now.document !== original.document || now.revision !== original.revision) {
      throwIpcError('PRECONDITION_FAILED', 'The Plugin market context changed');
    }
  };
  const check = () => verify(false);
  check();
  return { original, check, reply: authority.assertReply ? () => verify(true) : undefined, refresh: authority.refresh };
}

const operations = new AsyncLocalStorage<ReturnType<typeof captureMarketOperation>>();
export const marketOperation = () => operations.getStore();

export async function runMarketOperation<T>(authority: MarketAuthority, run: () => T | Promise<T>): Promise<T> {
  const operation = captureMarketOperation(authority);
  return operations.run(operation, async () => {
    try { return await run(); }
    finally { (operation.reply ?? operation.check)(); }
  });
}

export function marketRequestOptions(): Partial<ApiFetchOptions> {
  const operation = marketOperation();
  if (!operation) return {};
  return {
    beforeHop(baseUrl) {
      operation.check();
      if (baseUrl.replace(/\/+$/, '') !== operation.original.serverRoot.replace(/\/+$/, '')) {
        throwIpcError('PRECONDITION_FAILED', 'The Plugin market server changed');
      }
    },
    beforeDispatch: operation.check, skipAutoRefresh: true, skipSessionInvalidation: true,
  };
}

export async function refreshMarketCredential(check: () => void, fallback: () => Promise<boolean>) {
  const operation = marketOperation();
  const current = () => { operation?.check(); check(); };
  current();
  const refreshed = operation ? await operation.refresh?.(current) : await fallback();
  current();
  return refreshed === true;
}

export function desktopMarketAdmission(subscribe: (invalidated: () => void) => void, refresh: () => Promise<boolean>, attached: boolean) {
  let generation = 0;
  subscribe(() => { generation++; });
  return { generation: () => generation, refresh: attached ? undefined : async (check: () => void) => {
    check();
    const refreshed = await refresh();
    check();
    return refreshed;
  } };
}
