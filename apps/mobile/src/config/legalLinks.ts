import { AUTH_REGION } from '@/config/env';

export interface LegalLinks {
  termsOfService: string;
  privacyPolicy: string;
}

const CN_LEGAL_LINKS: LegalLinks = {
  termsOfService: 'https://cindy.cn/terms',
  privacyPolicy: 'https://cindy.cn/privacy',
};

const GLOBAL_LEGAL_LINKS: LegalLinks = {
  termsOfService: 'https://cindy.app/terms',
  privacyPolicy: 'https://cindy.app/privacy',
};

export const LEGAL_LINKS: LegalLinks =
  AUTH_REGION === 'global' ? GLOBAL_LEGAL_LINKS : CN_LEGAL_LINKS;
