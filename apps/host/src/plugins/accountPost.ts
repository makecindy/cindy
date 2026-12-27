import { UPSTREAM_REJECTION_CODES } from '../../../desktop/src/main/cindy-brain/ghostOauthBroker.js';
import type { createHostServerApi } from '../server-api.js';
import type { PluginAccountPorts } from './authorization.js';

export function createHostPluginAccountPost(options: {
  request: ReturnType<typeof createHostServerApi>;
  endpoint(service: Parameters<PluginAccountPorts['post']>[0]): string | null | undefined;
}): PluginAccountPorts['post'] {
  return (service, route, body, allowedErrorCodes) => options.request(route, {
    method: 'POST', body, timeoutMs: 15_000, redactErrorDetails: true,
    allowedRedactedErrorCodes: [...UPSTREAM_REJECTION_CODES, ...(allowedErrorCodes ?? [])],
    baseUrl: () => {
      const value = options.endpoint(service);
      if (!value) throw new Error('Plugin authorization service endpoint is unavailable');
      return value;
    },
  });
}
