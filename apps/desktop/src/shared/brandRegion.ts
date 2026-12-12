import {
  brandAppId,
  resolveCindyRegion,
  type CindyRegion,
} from '@cindy/maker-shared/brand-identity';

export const CURRENT_CINDY_REGION: CindyRegion = resolveCindyRegion(
  import.meta.env?.VITE_CINDY_AUTH_REGION,
);

export const PLUGIN_APP_REGION: 'cn' | 'global' = CURRENT_CINDY_REGION === 'global' ? 'global' : 'cn';

export const CURRENT_APP_ID: string = brandAppId(CURRENT_CINDY_REGION);
