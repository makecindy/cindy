import { CURRENT_CINDY_REGION } from './brandRegion';
import { legalLinksForRegion } from './legalLinksForRegion';

export type { LegalLinks } from './legalLinksForRegion';

export const LEGAL_LINKS = legalLinksForRegion(CURRENT_CINDY_REGION);
