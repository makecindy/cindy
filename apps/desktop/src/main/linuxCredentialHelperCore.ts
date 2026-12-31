import type { SafeStorage } from 'electron';
import { linuxDesktopIdentity } from './linuxPasswordStore.js';

export const LINUX_CREDENTIAL_HELPER_ARGUMENT = '--cindy-credential-helper';
export const LINUX_CREDENTIAL_HELPER_DIRECTORY = 'cindy-credential-';
export const MAX_LINUX_CREDENTIAL_REQUEST = 256 * 1024 * 1024;

const WALLETS = ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'] as const;
const SEALED_PREFIX = 'v11';

export type LinuxCredentialWallet = (typeof WALLETS)[number];
export type LinuxCredentialRequest =
  | { readonly operation: 'open' }
  | { readonly operation: 'encrypt' | 'decrypt'; readonly value: string; readonly wallet: LinuxCredentialWallet };
export type LinuxCredentialAnswer =
  | { readonly wallet: LinuxCredentialWallet; readonly value?: string }
  | { readonly error: 'no-session' | 'no-wallet' | 'unavailable' | 'undecryptable' };

export function hasLinuxDesktopSession(env: NodeJS.ProcessEnv): boolean {
  return Boolean(linuxDesktopIdentity(env) || env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

export function isLinuxCredentialWallet(value: unknown): value is LinuxCredentialWallet {
  return WALLETS.includes(value as LinuxCredentialWallet);
}

export function isSealedByLinuxWallet(value: string): boolean {
  return Buffer.from(value, 'base64').subarray(0, SEALED_PREFIX.length).toString('latin1') === SEALED_PREFIX;
}

export function answerLinuxCredentialRequest(raw: string,
  storage: Pick<SafeStorage, 'isEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptString' | 'decryptString'>): LinuxCredentialAnswer {
  const request = JSON.parse(raw) as { operation?: unknown; value?: unknown; wallet?: unknown };
  const available = storage.isEncryptionAvailable();
  const wallet = storage.getSelectedStorageBackend();
  if (!isLinuxCredentialWallet(wallet)) return { error: 'no-wallet' };
  if (!available) return { error: 'unavailable' };
  if (request.operation === 'open') return { wallet };
  if (typeof request.value !== 'string' || request.wallet !== wallet) return { error: 'unavailable' };
  if (request.operation === 'encrypt') {
    const value = storage.encryptString(request.value).toString('base64');
    return isSealedByLinuxWallet(value) ? { wallet, value } : { error: 'unavailable' };
  }
  if (request.operation !== 'decrypt') return { error: 'unavailable' };
  if (!isSealedByLinuxWallet(request.value)) return { error: 'undecryptable' };
  try { return { wallet, value: storage.decryptString(Buffer.from(request.value, 'base64')) }; }
  catch { return { error: 'undecryptable' }; }
}
