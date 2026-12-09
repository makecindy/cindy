import { ServerApiError, serverApiFetch, type ApiFetchOptions } from '../serverApiClient.desktop';
import { getClientEndpoint } from '../clientEndpointsService';

function requireSkillhubApiBaseUrl(): string {
  const baseUrl = getClientEndpoint('cindySkillHubApiBaseUrl');
  if (!baseUrl) {
    throw new ServerApiError(
      'UNSUPPORTED_CAPABILITY',
      0,
      'Cindy Skill Hub is not configured for this environment',
    );
  }
  return baseUrl;
}

export async function skillhubApiFetch<T>(
  apiPath: string,
  opts: Omit<ApiFetchOptions, 'baseUrl'> = {},
): Promise<T> {
  requireSkillhubApiBaseUrl();
  return serverApiFetch<T>(apiPath, {
    ...opts,
    baseUrl: requireSkillhubApiBaseUrl,
    logLabel: opts.logLabel ?? '/api/skills-hub',
  });
}
