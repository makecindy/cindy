import { CURRENT_CINDY_REGION } from './brandRegion.js';

export const BILLING_CURRENCY = CURRENT_CINDY_REGION === 'global' ? 'usd' : 'cny';
