import { createHash } from 'node:crypto';

export interface PiCacheCompatibility {
  providerId: string;
  modelId: string;
  wireModelId: string;
  routeKey: string;
  applied: boolean;
}

export function piCacheRouteKey(endpoint: string, api: string): string | undefined {
  try {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return undefined;
    url.hash = '';
    return createHash('sha256').update(JSON.stringify(['pi-cache-v1', api, url.href])).digest('hex');
  } catch {
    return undefined;
  }
}
