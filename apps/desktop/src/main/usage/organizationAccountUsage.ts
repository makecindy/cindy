import { serverApiFetch } from '../serverApiClient.desktop.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import {
  parseOrganizationQuotaResponse,
  type ClaudeAccountUsageSnapshot,
} from './organizationAccountUsageCore.js';

/** Model Access is the only quota source; null means unavailable. */
export async function readOrganizationAccountUsage(): Promise<ClaudeAccountUsageSnapshot | 'unlimited' | null> {
  try {
    const data = await serverApiFetch<unknown>('/api/model-access/quota', {
      baseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
      timeoutMs: 8000, redactErrorDetails: true,
    });
    return parseOrganizationQuotaResponse(data);
  } catch {
    return null;
  }
}
