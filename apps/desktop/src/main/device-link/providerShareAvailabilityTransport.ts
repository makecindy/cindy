import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch, type ApiFetchOptions } from '../serverApiClient.desktop.js';
import { providerShareOwnerKey } from './providerShareApi.js';
import { clearStandbyPublishedPolicyForShare } from './providerShareAvailabilityBackoff.js';

/** Pure read-only availability actions (no write rate-limit bucket or state mutation). */
const READ_ONLY_AVAILABILITY_ACTIONS = new Set(['policy', 'catalog', 'lookup', 'prepare', 'usage-read']);

export async function shareAvailabilityRequest<T>(
  shareId: string,
  action: string,
  body: unknown = {},
  alternate?: () => Promise<unknown>,
  options?: Pick<ApiFetchOptions, 'expectedErrors'> & { preSend?: () => void },
): Promise<T> {
  const assertCurrent = captureProviderManagementScope();
  const owner = providerShareOwnerKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const verify = () => {
    options?.preSend?.();
    assertCurrent();
    if (providerShareOwnerKey() !== owner || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint) throw new ProviderShareScopeChangedError();
  };
  verify();
  const result = await (alternate
    ? alternate()
    : serverApiFetch<unknown>(`/api/device-link/provider-shares/availability/${encodeURIComponent(shareId)}/${action}`, {
      method: 'POST', body, baseUrl: () => { verify(); return endpoint; }, timeoutMs: 15_000,
      ...(READ_ONLY_AVAILABILITY_ACTIONS.has(action) ? { transientGatewayRetries: 1 as const } : {}),
      allowedRedactedErrorCodes: ['NOT_FOUND'],
      ...(options?.expectedErrors ? { expectedErrors: options.expectedErrors } : {}),
      cache: 'no-store', logLabel: '/api/device-link/provider-shares/availability', redactErrorDetails: true,
    })).catch(error => {
      // Late errors must not trigger revocation cleanup in a different account.
      verify();
      throw error;
    });
  verify();
  return result as T;
}

export async function disableShareAvailability(shareId: string): Promise<void> {
  clearStandbyPublishedPolicyForShare(shareId);
  await shareAvailabilityRequest(shareId, 'disable');
}
