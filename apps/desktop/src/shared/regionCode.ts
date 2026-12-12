import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

export const CINDY_REGION_CODE: Readonly<Record<CindyRegion, string | null>> = Object.freeze({
  cn: 'CN',
  global: null,
  dev: 'Dev',
});

export function shouldLabelRegion(region: CindyRegion | undefined): boolean {
  return !!region && typeof CINDY_REGION_CODE[region] === 'string';
}
