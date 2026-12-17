import { CURRENT_CINDY_REGION } from './brandRegion';

export interface LegalLinks {
  termsOfService: string;
  privacyPolicy: string;
  giftCardTerms: string;
}

const CN_LEGAL_LINKS: LegalLinks = {
  termsOfService: 'https://cindy.cn/terms',
  privacyPolicy: 'https://cindy.cn/privacy',
  giftCardTerms: 'https://cindy.cn/gift-card-terms',
};

const GLOBAL_LEGAL_LINKS: LegalLinks = {
  termsOfService: 'https://cindy.app/terms',
  privacyPolicy: 'https://cindy.app/privacy',
  giftCardTerms: 'https://cindy.app/gift-card-terms',
};

export function legalLinksForRegion(region: typeof CURRENT_CINDY_REGION): LegalLinks {
  return region === 'global' ? GLOBAL_LEGAL_LINKS : CN_LEGAL_LINKS;
}

export const LEGAL_LINKS = legalLinksForRegion(CURRENT_CINDY_REGION);

