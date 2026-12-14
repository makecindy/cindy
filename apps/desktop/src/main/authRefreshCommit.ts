import {
  accountVaultKey,
  storedAccountMetadataFromMembership,
  type AuthRegion,
  type AuthTokenPair,
  type StoredAccountMetadata,
} from '@cindy/auth-client';
import { loggedOutAccountKeySet, restoreLoggedOutVaultAccount } from './authAccountLogoutPolicy';

export const AUTH_ACCOUNT_VAULT_VERSION = 2 as const;

export const AUTH_ACCOUNT_VAULT_LOCK_FILE = '.cindy-auth-accounts-v1.lock';

export interface StoredResourceSession {
  realm: AuthRegion;
  refreshToken: string;
  metadata: StoredAccountMetadata;
  lastUsedAt: number;
}

export interface StoredPassportSession {
  realm: AuthRegion;
  passportId: string;
  accountRefreshToken: string;
  memberships: StoredAccountMetadata[];
}

export interface AuthAccountVault {
  version: typeof AUTH_ACCOUNT_VAULT_VERSION;
  activeAccountKey: string | null;
  resources: Record<string, StoredResourceSession>;
  passports: Record<string, StoredPassportSession>;
  loggedOutAccountKeys?: string[];
  signedOutAt?: number;
}

export type ActiveRefreshCredentialCommit = 'active' | 'inactive' | 'discarded';

export function writeResourceSessionToVault(
  vault: AuthAccountVault,
  pair: AuthTokenPair,
  realm: AuthRegion,
  passportId: string,
  options: {
    markActive?: boolean;
    lastUsedAt?: number;
    restoreLoggedOutAccount?: boolean;
  } = {},
): void {
  const key = accountVaultKey(realm, pair.membership.id);
  if (options.restoreLoggedOutAccount) restoreLoggedOutVaultAccount(vault, key);
  vault.resources[key] = {
    realm,
    refreshToken: pair.refreshToken,
    metadata: storedAccountMetadataFromMembership(pair.membership, passportId),
    lastUsedAt: options.lastUsedAt ?? Date.now(),
  };
  if (options.markActive !== false) {
    delete vault.signedOutAt;
    vault.activeAccountKey = key;
  }
}

export function applyRefreshedCredentialsToVault(
  vault: AuthAccountVault,
  input: {
    pair: AuthTokenPair;
    realm: AuthRegion;
    requestedRefreshToken: string;
    allowUnclaimedVault?: boolean;
    buildRegion: AuthRegion;
    readStoredSession(): { realm: AuthRegion; refreshToken: string } | null;
    readLegacyResourceRefreshToken(): string | null;
  },
): ActiveRefreshCredentialCommit {
  const { pair, realm, requestedRefreshToken } = input;
  const key = accountVaultKey(realm, pair.membership.id);
  const latestSession = input.readStoredSession();
  const requestedTokenStillStored =
    (latestSession?.realm === realm && latestSession.refreshToken === requestedRefreshToken) ||
    (vault.activeAccountKey === key &&
      vault.resources[key]?.realm === realm &&
      vault.resources[key]?.refreshToken === requestedRefreshToken) ||
    (realm === input.buildRegion &&
      input.readLegacyResourceRefreshToken() === requestedRefreshToken);
  const canClaimUninitializedVault =
    input.allowUnclaimedVault === true &&
    vault.activeAccountKey === null &&
    typeof vault.signedOutAt !== 'number' &&
    Object.keys(vault.resources).length === 0 &&
    !loggedOutAccountKeySet(vault).has(key);
  const stillOwnsActiveSession =
    requestedTokenStillStored && (vault.activeAccountKey === key || canClaimUninitializedVault);
  const passportId = pair.membership.passportId;
  if (
    passportId &&
    (stillOwnsActiveSession || vault.resources[key]?.refreshToken === requestedRefreshToken)
  ) {
    writeResourceSessionToVault(vault, pair, realm, passportId, {
      markActive: stillOwnsActiveSession,
    });
  }
  if (stillOwnsActiveSession) return 'active';
  return vault.resources[key] ? 'inactive' : 'discarded';
}
