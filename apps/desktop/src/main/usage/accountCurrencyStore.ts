import { app } from 'electron';

import { createAccountCurrencyStore } from './accountCurrencyStoreCore.js';

const desktopAccountCurrencyStore = createAccountCurrencyStore({
  app: { getPath: (name) => app.getPath(name) },
});
type Instance = typeof desktopAccountCurrencyStore;

export function rememberAccountCurrency(...args: Parameters<Instance['rememberAccountCurrency']>): ReturnType<Instance['rememberAccountCurrency']> {
  return desktopAccountCurrencyStore.rememberAccountCurrency(...args);
}

export function noteActiveAccount(...args: Parameters<Instance['noteActiveAccount']>): ReturnType<Instance['noteActiveAccount']> {
  return desktopAccountCurrencyStore.noteActiveAccount(...args);
}

export function hydrateAccountCurrency(...args: Parameters<Instance['hydrateAccountCurrency']>): ReturnType<Instance['hydrateAccountCurrency']> {
  return desktopAccountCurrencyStore.hydrateAccountCurrency(...args);
}

export function __resetAccountCurrencyStoreForTesting(): void {
  desktopAccountCurrencyStore.__resetAccountCurrencyStoreForTesting();
}

export function __flushAccountCurrencyStoreForTesting(): Promise<void> {
  return desktopAccountCurrencyStore.__flushAccountCurrencyStoreForTesting();
}
