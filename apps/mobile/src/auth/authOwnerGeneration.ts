import { accountVaultKey, type AuthRegion } from '@cindy/auth-client';
import { endEveryRemoteAccess } from '@cindy/maker-shared/remote-access-scope';

export interface MobileAuthOwnerGeneration {
  readonly accountId: string;
  readonly accountKey: string;
  readonly generation: number;
  readonly switching?: true;
}

const listeners = new Set<() => void>();
export function subscribeMobileAuthOwner(listener: () => void): () => void {
  listeners.add(listener); return () => { listeners.delete(listener); };
}

let current: MobileAuthOwnerGeneration = {
  accountId: '',
  accountKey: '',
  generation: 0,
};

export function setMobileAuthOwner(
  accountId: string | null | undefined,
  realm: AuthRegion = 'global',
): void {
  publishMobileAuthOwner(accountId, realm, false);
}

export function invalidateMobileAuthOwnerForSwitch(): void {
  publishMobileAuthOwner(null, 'global', true);
}

function publishMobileAuthOwner(
  accountId: string | null | undefined,
  realm: AuthRegion,
  switching: boolean,
): void {
  const normalized = accountId?.trim() ?? '';
  const accountKey = normalized ? accountVaultKey(realm, normalized) : '';
  if (current.accountKey === accountKey && !!current.switching === switching) return;
  current = {
    accountId: normalized,
    accountKey,
    generation: current.generation + 1,
    ...(switching ? { switching: true as const } : {}),
  };
  endEveryRemoteAccess();
  for (const listener of listeners) listener();
}

export function getMobileAuthOwner(): MobileAuthOwnerGeneration {
  return current;
}

export function isMobileAuthOwnerCurrent(
  owner: MobileAuthOwnerGeneration,
): boolean {
  return (
    current.accountKey === owner.accountKey
    && current.generation === owner.generation
  );
}

const MAX_REMEMBERED_ACCESS_TOKENS = 32;
const accessTokenAccounts = new Map<string, string>();

export function rememberMobileAccessToken(token: string | null): void {
  if (!token || !current.accountKey) return;
  accessTokenAccounts.delete(token);
  accessTokenAccounts.set(token, current.accountKey);
  if (accessTokenAccounts.size > MAX_REMEMBERED_ACCESS_TOKENS) {
    accessTokenAccounts.delete(accessTokenAccounts.keys().next().value!);
  }
}

export function mobileTokenAccountKey(token: string | null | undefined): string | undefined {
  return token ? accessTokenAccounts.get(token) : undefined;
}

export function isMobileAccessTokenAccountCurrent(token: string | null | undefined, accountKey = mobileTokenAccountKey(token)): boolean {
  return accountKey ? accountKey === current.accountKey : !current.switching;
}

export const __testing = {
  reset(): void {
    accessTokenAccounts.clear();
    current = { accountId: '', accountKey: '', generation: 0 };
  },
};
