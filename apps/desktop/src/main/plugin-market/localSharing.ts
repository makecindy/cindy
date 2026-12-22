import { request as uploadRequest } from 'undici';
import { createLocalMarketSharing } from './stage5MarketShareCore.js';
import { marketOperation, refreshMarketCredential } from './stage5MarketCatalogCore.js';
import { installSharedPlugin } from './localShareInstallCore.js';
import { app } from 'electron';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import * as auth from '../authManager.js';
import { getGhostManager, installLocalPluginSharePackage } from '../cindy-brain/index.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import { getBuildClientEndpoint } from '../clientEndpointsService.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { onQuit } from '../lifecycle.js';
import { PluginPublisherPutError, putLocalFile } from '../plugin-publisher/putObject.js';
import { serverApiFetch, ServerApiError } from '../serverApiClient.desktop.js';
import { rememberIssuedClipboardText } from '../textClipboard.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { pluginObjectUrlOptions } from './objectUrlPolicy.js';
import { downloadVerifiedPlugin } from './download.js';

function ownerKey(): string {
  const state = auth.getAuthState();
  if (isAppSessionBoundaryPending() || !state.isAuthenticated || !state.user)
    throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in to share a local plugin');
  return JSON.stringify([activeOwnerScopeKey(), state.ownerGeneration, auth.getActiveAuthRealm(), state.user.id]);
}
function accessForOwner(operationCheck?: () => void) {
  const original = marketOperation();
  const owner = ownerKey();
  const realm = auth.getActiveAuthRealm();
  const endpoints = { plugin: getBuildClientEndpoint('pluginApiBaseUrl'), share: getBuildClientEndpoint('shareBaseUrl') };
  if (!endpoints.plugin) throwIpcError('SHARE_NOT_CONFIGURED', 'Local plugin sharing is not configured');
  const assertCurrent = () => {
    original?.check();
    operationCheck?.();
    if (getBuildClientEndpoint('pluginApiBaseUrl') !== endpoints.plugin || getBuildClientEndpoint('shareBaseUrl') !== endpoints.share || ownerKey() !== owner) throwIpcError('OWNER_CHANGED', 'Local share account changed');
  };
  return {
    owner, realm, assertCurrent, shareBaseUrl: endpoints.share,
    async request(service: 'plugin' | 'share', route: string, method = 'GET', body?: unknown) {
      if (!endpoints[service]) throwIpcError('SHARE_NOT_CONFIGURED', 'Sharing is not configured');
      const run = async () => {
        assertCurrent();
        const token = auth.getAccessToken();
        if (!token) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in to access a local share');
        const value = await serverApiFetch<unknown>(route, {
          baseUrl: endpoints[service], beforeHop: assertCurrent, beforeDispatch: assertCurrent, token, method, body, cache: 'no-store', timeoutMs: 20_000,
          headers: { 'x-cindy-version': app.getVersion(), 'X-Cindy-Auth-Realm': realm },
          skipAutoRefresh: true, skipSessionInvalidation: true, redactErrorDetails: true,
          allowedRedactedErrorCodes: ['TOKEN_EXPIRED', 'LOCAL_SHARE_UPLOAD_INCOMPLETE'],
          logLabel: service === 'plugin' ? '/api/local-plugin-shares' : '/api/shares',
        });
        assertCurrent(); return value;
      };
      try { return await run(); }
      catch (error) {
        assertCurrent();
        if (error instanceof ServerApiError && error.statusCode === 401 && error.code === 'TOKEN_EXPIRED') {
          if (!(await refreshMarketCredential(assertCurrent, auth.refresh))) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to read the local share');
          assertCurrent(); return run();
        }
        throw error;
      }
    },
  };
}

const local = createLocalMarketSharing({
  access: accessForOwner, list: () => getGhostManager().list(),
  inspect: (file, source) => getGhostManager().inspect(file, source), tempRoot: () => app.getPath('temp'),
  region: () => CURRENT_CINDY_REGION === 'global' ? 'global' : 'cn',
  allowClipboard: rememberIssuedClipboardText, objectUrls: pluginObjectUrlOptions,
  async put(handle, prepared, sizeBytes, check) {
    try {
      await putLocalFile(handle, { putUrl: prepared.putUrl!, headers: prepared.headers!, sizeBytes,
        requestImpl(url, init) {
          check();
          return uploadRequest(url, { ...init, maxRedirections: 0 } as Parameters<typeof uploadRequest>[1]);
        },
      });
    } catch (error) {
      if (!(error instanceof PluginPublisherPutError) || error.disposition !== 'commit_same_upload') throw error;
    }
  },
});
export const { prepareLocalPluginShare, releaseLocalPluginShare, releaseLocalPluginSharesForCaller, readLocalPluginShare } = local;

export async function installLocalPluginShare(snapshotId: string, expected: unknown, prompt: GhostInstallConsentPrompt, assertScope?: () => void) {
  return installSharedPlugin(snapshotId, expected, prompt, {
    access() {
      const access = accessForOwner();
      return {
        assertCurrent() { access.assertCurrent(); assertScope?.(); },
        ticket: id => access.request('plugin', `/api/local-plugin-shares/${id}/download`),
      };
    },
    tempRoot: () => app.getPath('temp'), urlOptions: pluginObjectUrlOptions,
    download: downloadVerifiedPlugin, install: installLocalPluginSharePackage,
  });
}

onQuit('local-plugin-share-snapshots', async () => { await local.close(); }, 'async');
