import { createHash } from 'node:crypto';
import {
  forgetProviderShareGuestPrefs,
  invalidateProviderShareGuestPrefsCache,
  isProviderShareCredentialConsentSkipped,
  retryProviderShareGuestPrefsRemovals,
  setProviderShareCredentialConsent,
} from '../../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import { PROVIDER_SHARE_ACTIONABLE_CODES } from '../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostReceivedShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import {
  createProviderShareGuestLocal,
  type ProviderShareGuestLocalNetwork,
  type ProviderShareGuestLocalPrefs,
} from '../agent/wave4/providerShareGuestLocalCore.js';
import type { HostReceivedSharesDeps } from '../agent/provider-share-received.js';
import type { createHostServerApi } from '../server-api.js';

const ALLOWED_REDACTED_CODES = Object.keys(PROVIDER_SHARE_ACTIONABLE_CODES);
const PREVIEW_PATH = '/api/device-link/provider-shares/preview';

export interface HostProviderShareGuestLocalDeps {
  receivedShares(): HostReceivedShareAccess | null;
  serverApi?: ReturnType<typeof createHostServerApi>;
  endpoint(): string;
  authApiBaseUrl(): string;
  encryptedSharing(): boolean;
  holdGeneration(): number;
  writable(): void;
  assertCurrent(): void;
  pollMs?: number;
}

function refused(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider sharing is no longer available');
}

function valid(check: () => void) {
  try { check(); return true; } catch { return false; }
}

export function createHostProviderShareGuestPrefs(writable: () => void): NonNullable<HostReceivedSharesDeps['guestPrefs']> {
  return {
    isCredentialConsentSkipped(shareId, mode) {
      invalidateProviderShareGuestPrefsCache();
      return isProviderShareCredentialConsentSkipped(shareId, mode);
    },
    retryRemovals: () => valid(writable) ? retryProviderShareGuestPrefsRemovals(writable) : undefined,
  };
}

export function createHostProviderShareGuestLocal(deps: HostProviderShareGuestLocalDeps) {
  let last: { key: string; network: ProviderShareGuestLocalNetwork } | undefined;
  const network = (): ProviderShareGuestLocalNetwork | null => {
    const serverApi = deps.serverApi;
    if (!serverApi) return null;
    const endpoint = deps.endpoint(), auth = deps.authApiBaseUrl(), generation = deps.holdGeneration();
    const key = JSON.stringify([endpoint, auth, generation]);
    if (last?.key === key) return last.network;
    const admitted = (beforeDispatch: () => void) => () => {
      deps.writable();
      if (deps.holdGeneration() !== generation) refused();
      beforeDispatch();
    };
    const next: ProviderShareGuestLocalNetwork = {
      endpoint: () => endpoint,
      encryptedSharing: () => deps.encryptedSharing(),
      request(path, init) {
        const retryableRead = init.method === 'GET' || path === PREVIEW_PATH;
        return serverApi<unknown>(path, {
          baseUrl: endpoint, method: init.method, ...(init.body !== undefined ? { body: init.body } : {}),
          beforeDispatch: admitted(init.beforeDispatch),
          timeoutMs: 15_000, ...(retryableRead ? { transientGatewayRetries: 1 as const } : {}),
          cache: 'no-store', logLabel: '/api/device-link/provider-shares',
          redactErrorDetails: true, allowedRedactedErrorCodes: ALLOWED_REDACTED_CODES,
        });
      },
      async identityCard(nonce, beforeDispatch) {
        const value = await serverApi<{ card?: unknown }>('/api/me/identity-card', {
          baseUrl: auth, method: 'POST', body: { audience: 'cindy-provider-share', purpose: 'share-request', nonce },
          beforeDispatch: admitted(beforeDispatch), timeoutMs: 15_000,
          cache: 'no-store', logLabel: '/api/me/identity-card',
          redactErrorDetails: true, allowedRedactedErrorCodes: ['RATE_LIMITED', 'UNAUTHORIZED'],
        });
        return value?.card;
      },
    };
    last = { key, network: next };
    return next;
  };
  const prefs: ProviderShareGuestLocalPrefs = {
    forget: (shareId, guard) => forgetProviderShareGuestPrefs(shareId, () => { deps.writable(); guard(); }),
    setCredentialConsent: (shareId, region, skip, guard) =>
      setProviderShareCredentialConsent(shareId, region, skip, () => { deps.writable(); guard(); }),
    credentialConsentSkipped(shareId) {
      invalidateProviderShareGuestPrefsCache();
      return isProviderShareCredentialConsentSkipped(shareId);
    },
  };
  return createProviderShareGuestLocal({
    receivedShares: () => deps.receivedShares(),
    network,
    prefs,
    sha256Hex: value => createHash('sha256').update(value).digest('hex'),
    assertCurrent: () => deps.assertCurrent(),
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
}
