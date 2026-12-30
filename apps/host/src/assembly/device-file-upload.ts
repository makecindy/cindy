import { AsyncLocalStorage } from 'node:async_hooks';
import { requireAppCapability } from '../../../desktop/src/main/appCapabilities.js';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { createMediaTransfer, DirectMediaRouteState, type MediaTransferPorts } from '../../../desktop/src/main/device-link/mediaTransfer.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { hostOutbound } from '../outbound.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import type { WorktreesServices } from './wiring/worktrees.js';

export const DEVICE_FILE_UPLOAD_NOTES = {
  instance: 'Files sent to other devices have their own upload transfer. The companion picture transfer stays download-only.',
  region: 'The server is chosen per request from the account that is signed in then, because the wiring runs before sign-in and an account can belong to the other region.',
  stream: 'Every file is sent in pieces, so a revoked guest, another account or a new encryption rule stops a small upload too. Redirects are refused. Through a proxy, a request that may follow one is first read into memory whole.',
  owner: 'Every server call of one upload, including the removal of a discarded copy, stays with the account that started it.',
};

export function createDeviceFileUpload(ports: Pick<WorktreesServices, 'account' | 'serverApi'>) {
  const owners = new AsyncLocalStorage<string>();
  const route = new DirectMediaRouteState(() => Date.now());
  const api: MediaTransferPorts['deviceLinkApiFetch'] = <T>(path: string, options?: Parameters<MediaTransferPorts['deviceLinkApiFetch']>[1]) => {
    if (activeOwnerScopeKey() !== owners.getStore()) throwIpcError('OWNER_CHANGED', 'The upload belongs to another account');
    const baseUrl = readAuthEndpoints(ports.account.realm ?? resolveHostRegion()).deviceLinkApiBaseUrl;
    if (!baseUrl) throwIpcError('PRECONDITION_FAILED', 'Device Link is unavailable');
    return ports.serverApi<T>(path, { ...options, baseUrl, cache: 'no-store', redactErrorDetails: true });
  };
  const fetch: MediaTransferPorts['uploadFetch'] = (url, init) => hostOutbound.outboundFetch(url, { ...init, redirect: 'error' });
  const { uploadLocalFile, removeRemote } = createMediaTransfer({
    fetch, uploadFetch: fetch, streamThreshold: 0,
    deviceLinkApiFetch: api, officialDeviceLinkApiFetch: api, requireAppCapability, mediaRouteForUpload: () => route,
  });
  const owned = <Args extends unknown[], T>(call: (...args: Args) => T) =>
    (...args: Args) => owners.run(activeOwnerScopeKey(), () => call(...args));
  return { uploadLocalFile: owned(uploadLocalFile), removeRemote: owned(removeRemote) };
}
