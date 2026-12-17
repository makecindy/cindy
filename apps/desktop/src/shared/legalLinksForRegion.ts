import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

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

export function legalLinksForRegion(region: CindyRegion): LegalLinks {
  return region === 'global' ? GLOBAL_LEGAL_LINKS : CN_LEGAL_LINKS;
}
