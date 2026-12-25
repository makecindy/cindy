import { AsyncLocalStorage } from 'node:async_hooks';
import { PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES, PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.js';
import { createOfficialModelPager } from '../../../desktop/src/main/plugin-market/officialModelPageCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostPluginMarketRequest } from './plugin-market-reads.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createOfficialModelDocuments } from './official-model-documents.js';

export function createHostOfficialModelPages(deps: {
  request: <T>(path: string, options: Parameters<HostPluginMarketRequest>[1] & { authAdmission(): boolean }) => Promise<T>;
  endpoint(): string;
  ownerKey(): string;
}) {
  const documents = createOfficialModelDocuments();
  const page = createOfficialModelPager();
  const permissions = new AsyncLocalStorage<{ signal: AbortSignal; check(): void }>();
  let market: { scope: string; api: PluginMarketApi } | undefined;
  function makeApi(endpoint: string, locale: string, clientVersion: string) {
    return new PluginMarketApi((path, options) => {
      const hop = permissions.getStore();
      if (!hop) throw new Error('Market read requires an active page');
      hop.check();
      return deps.request(path, { ...options, baseUrl: () => endpoint, logLabel: '/api/plugins', redactErrorDetails: true,
        allowedRedactedErrorCodes: options.allowedRedactedErrorCodes ?? PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES,
        headers: { ...options.headers, 'Accept-Language': locale }, signal: hop.signal, beforeDispatch: hop.check,
        skipSessionInvalidation: true, authAdmission: () => { hop.check(); return true; },
      });
    }, () => clientVersion, () => endpoint);
  }
  return {
    ...documents,
    async invoke(ctx: HostIpcHandlerContext, cancel: boolean, cursor: string | null) {
      const { paging, callerDocument, uiLocale } = ctx;
      if (!paging || !callerDocument || !uiLocale) throwIpcError('INVALID_PARAMS', 'Model picker identity is missing');
      const lifetime = documents.admit(paging.connection, callerDocument, paging.sequence, ctx.owner, cancel);
      if (!lifetime) return;
      const signal = AbortSignal.any([ctx.signal, lifetime]);
      const ownerKey = deps.ownerKey();
      const endpoint = deps.endpoint();
      if (!endpoint) throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin market is not configured');
      const assertOwner = () => {
        if (deps.ownerKey() !== ownerKey || deps.endpoint() !== endpoint)
          throwIpcError('PRECONDITION_FAILED', 'Plugin owner or endpoint changed');
      };
      const assertCurrent = () => { assertOwner(); signal.throwIfAborted(); };
      ctx.registerReplyCheck?.(() => { assertCurrent(); return true; });
      const assertCurrentHop = (hop: AbortSignal) => ({
        signal: hop, check() { assertOwner(); hop.throwIfAborted(); },
      });
      const scope = JSON.stringify([ownerKey, endpoint, uiLocale, paging.clientVersion]);
      if (market?.scope !== scope) market = { scope, api: makeApi(endpoint, uiLocale, paging.clientVersion) };
      const api = market.api;
      const result = await page(cursor, scope, {
        signal, catalog: options => permissions.run(assertCurrentHop(signal), () => api.catalog(options)),
        detail: (id, sharedSignal) => permissions.run(assertCurrentHop(sharedSignal), () => api.detail(id)),
      }, () => !signal.aborted, assertCurrent);
      assertCurrent();
      return result;
    },
  };
}
