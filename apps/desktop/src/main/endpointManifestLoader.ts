import {
  readTrustedEndpointCache,
  resolveResilientEndpointManifest,
  type ClientEndpointRegion,
  type ResilientEndpointDeps,
} from '@cindy/maker-shared/client-endpoints';
import { readEndpointManifestCache, writeEndpointManifestCache } from './endpointManifestCache';

export function resolveDesktopEndpointManifest(
  userDataDir: string,
  region: ClientEndpointRegion,
  baseUrl: string,
  fetchText: ResilientEndpointDeps['fetchText'],
  cacheMode: 'read-write' | 'read-only' = 'read-write',
) {
  const sourceUrl = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/endpoint.json` : '';
  return resolveResilientEndpointManifest({
    region,
    sourceUrl,
    fetchText,
    readCache: () => {
      const scoped = readEndpointManifestCache(userDataDir, region);
      if (readTrustedEndpointCache(scoped, region, sourceUrl)) return scoped;
      return readEndpointManifestCache(userDataDir);
    },
    writeCache: cacheMode === 'read-write'
      ? entry => writeEndpointManifestCache(userDataDir, entry, region)
      : undefined,
  });
}
