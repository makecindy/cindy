import { createHostHarnessVersionReader } from '../agent/harness-version.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { resolveHostRegion } from '../profile-path.mjs';

export function assembleMakerBinaryVersion(ports: Omit<Parameters<typeof createHostHarnessVersionReader>[0], 'manifestBaseUrl'>) {
  return {
    readHarnessVersion: createHostHarnessVersionReader({
      ...ports,
      manifestBaseUrl: () => process.env.XDT_CDN_BASE_URL?.trim() || readAuthEndpoints(resolveHostRegion()).cdnBaseUrl,
    }),
  };
}
