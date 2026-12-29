import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBundledEndpointManifest } from '@cindy/maker-shared/client-endpoints';
import { CURRENT_CINDY_REGION } from '../brandRegion';
import { ENDPOINT_MANIFEST_BASE_URL } from '../endpoints';

describe('desktop vitest region and endpoint alignment', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('aligns CURRENT_CINDY_REGION with bundled ENDPOINT_MANIFEST_BASE_URL', () => {
    expect(CURRENT_CINDY_REGION).not.toBe('dev');
    expect(
      getBundledEndpointManifest(
        CURRENT_CINDY_REGION as 'cn' | 'global',
        `${ENDPOINT_MANIFEST_BASE_URL}/endpoint.json`,
      ),
    ).not.toBeNull();
  });

  it('keeps VITE_CINDY_AUTH_REGION dynamically stubbable via vi.stubEnv', () => {
    vi.stubEnv('VITE_CINDY_AUTH_REGION', 'cn');
    expect(import.meta.env.VITE_CINDY_AUTH_REGION).toBe('cn');
    vi.stubEnv('VITE_CINDY_AUTH_REGION', 'global');
    expect(import.meta.env.VITE_CINDY_AUTH_REGION).toBe('global');
  });
});
