import type { SharedWiringServices } from './services.js';

export type AccountsCompanionsServices = Pick<SharedWiringServices, never>;

export function wireAccountsCompanions(_ports: AccountsCompanionsServices) {
  return {};
}
