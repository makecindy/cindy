/**
 * Read-only Plugin market channels for the Node Host.
 *
 * The market client (`PluginMarketApi`) is the same Electron-free module the desktop
 * uses, so request shaping, parsers and redaction never fork. This module only
 * supplies the Host's owner/session facts.
 *
 * 4C-1 binds the two reads whose producer already exists on the Host:
 * - `author-usage`: one server read; the shared client already disables its own
 *   401 refresh, so a read never turns into a credential write.
 * - `git-preflight`: one `git --version`, no disk write.
 *
 * The review family (review-target/reviews/my-review) arrives with the install ledger
 * in 4C-2. The desktop review target projects the install ledger, the installed
 * plugin list, manifest identity and the organization/seed update route; a Host that
 * has not bound those cannot publish an honest installed version, and an installed
 * instance must never be reported as `installedVersion: null`. Catalog-shaped reads
 * and the local source/icon reads arrive with their batches too.
 */
import { isValidPluginResourceId } from '@cindy/plugin-protocol';

import { PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES, type Fetcher, type PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.js';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import { checkGitPreflight, type GitPreflightResult } from '../../../desktop/src/main/plugin-market/sources/preflight.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface PluginMarketOwner {
  mode: 'cloud' | 'local';
  dataOwnerId: string | null;
  generation: number;
}

export interface PluginMarketReadsDeps {
  /** Shared market client; the Host wires its authenticated loopback-capable fetcher. */
  api: PluginMarketApi;
  /** `pluginApiBaseUrl` from the current endpoint manifest; `''` when unconfigured. */
  endpoint: () => string;
  token: () => string | null;
  /** Current owner of the profile the Host serves. */
  owner: () => PluginMarketOwner;
  /** Throws PRECONDITION_FAILED once the owner or an account boundary moved. */
  assertCurrent: () => void;
}

/** The authenticated Host request the shared market client calls (createHostServerApi). */
export type HostPluginMarketRequest = <T>(apiPath: string, options: ApiFetchOptions) => Promise<T>;

/**
 * Bind the shared market client to the Host's authenticated fetch. The redacted log
 * label and allowlisted business codes keep Plugin IDs and response details out of
 * Host logs, exactly as on the desktop.
 */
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

    /**
     * Read the server's author-authorized aggregate; anonymous or mismatched owners get null.
     * The caller signal is threaded into both physical requests (capabilities probe and the
     * aggregate) so a disconnected caller stops issuing upstream work.
     */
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
