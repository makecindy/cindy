import { isValidPluginResourceId } from '@cindy/plugin-protocol';

import { PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES, type Fetcher, type PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.js';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import { checkGitPreflight, type GitPreflightResult } from '../../../desktop/src/main/plugin-market/sources/preflight.js';
import type { PluginUpdateAttentionHold } from '../../../desktop/src/shared/pluginUpdateAttention.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface PluginMarketOwner {
  mode: 'cloud' | 'local';
  dataOwnerId: string | null;
  generation: number;
}

export interface PluginMarketReadsDeps {
  api: PluginMarketApi;
  endpoint: () => string;
  token: () => string | null;
  owner: () => PluginMarketOwner;
  assertCurrent: () => void;
  listUpdateAttention?: () => PluginUpdateAttentionHold[] | Promise<PluginUpdateAttentionHold[]>;
}

export type HostPluginMarketRequest = <T>(apiPath: string, options: ApiFetchOptions) => Promise<T>;

export function createHostPluginMarketFetcher(request: HostPluginMarketRequest, baseUrl: () => string): Fetcher {
  return (apiPath, options) => request(apiPath, {
    ...options,
    baseUrl,
    redactErrorDetails: true,
    logLabel: '/api/plugins',
    allowedRedactedErrorCodes: options.allowedRedactedErrorCodes ?? PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES,
  });
}

function normalizedServerRoot(endpoint: string): string {
  return endpoint.replace(/\/+$/, '');
}

export function createHostPluginMarketReads(deps: PluginMarketReadsDeps) {
  return {
    gitPreflight: (): Promise<GitPreflightResult> => checkGitPreflight(),

    async listUpdateAttention(): Promise<PluginUpdateAttentionHold[]> {
      deps.assertCurrent();
      if (!deps.listUpdateAttention) return [];
      return await deps.listUpdateAttention();
    },

    async authorUsage(pluginId: string, signal?: AbortSignal) {
      if (!isValidPluginResourceId(pluginId)) return null;
      const owner = deps.owner();
      if (owner.mode !== 'cloud' || !owner.dataOwnerId) return null;
      const token = deps.token();
      const serverRoot = normalizedServerRoot(deps.endpoint());
      if (!token || !serverRoot) return null;
      return deps.api.authorUsage(pluginId, {
        token,
        serverRoot,
        signal,
        ownerScope: JSON.stringify([owner.mode, owner.dataOwnerId, owner.generation]),
        assertCurrent: () => {
          deps.assertCurrent();
          const now = deps.owner();
          if (now.mode !== owner.mode || now.dataOwnerId !== owner.dataOwnerId || now.generation !== owner.generation) {
            throwIpcError('PRECONDITION_FAILED', 'The active account changed during the Plugin operation');
          }
          if (normalizedServerRoot(deps.endpoint()) !== serverRoot) {
            throwIpcError('PRECONDITION_FAILED', 'Plugin usage scope changed');
          }
        },
      });
    },
  };
}

export type HostPluginMarketReads = ReturnType<typeof createHostPluginMarketReads>;
