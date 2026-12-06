/**
 * Electron-free saved-account vault persistence, listing, and Passport sync core
 * shared by the Desktop main process (`authManager.ts`) and Node Host (`apps/host`).
 *
 * Locking and network transport stay with the caller; this module owns the exact
 * vault schema, tombstone-first write/rollback order, account listing sort order,
 * and compare-and-swap rules so both processes read and write one identical format.
 */
import {
  accountVaultKey,
  AuthApiError,
  isStoredAccountMetadata,
  passportVaultKey,
  reconcileSavedAccountMetadata,
  storedAccountMetadataFromMembership,
  type AccountMembership,
  type AuthMembership,
  type AuthRegion,
  type AuthTokenPair,
  type StoredAccountMetadata,
} from '@cindy/auth-client';
import type { DesktopAccountSwitcherSnapshot, DesktopSavedAccount } from '../shared/authIpc.js';
import { parseDesktopAccountKey } from '../shared/authIpc.js';
import { loggedOutAccountKeySet, restoreLoggedOutVaultAccount } from './authAccountLogoutPolicy.js';
import { AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, AUTH_ACCOUNT_VAULT_KEY } from './authCredentialKeys.js';
import {
  AUTH_ACCOUNT_VAULT_VERSION,
  writeResourceSessionToVault,
  type AuthAccountVault,
  type StoredPassportSession,
} from './authRefreshCommit.js';
import { isDefinitiveRefreshError } from './authRefreshError.js';

export interface AuthVaultStore {
  read(key: string): string | null;
  write(key: string, value: string): void;
  remove(key: string): void;
}

export function emptyAuthAccountVault(): AuthAccountVault {
  return {
    version: AUTH_ACCOUNT_VAULT_VERSION,
    activeAccountKey: null,
    resources: {},
    passports: {},
  };
}

function parseLogoutTombstonesRaw(raw: string | null): string[] {
  if (raw === null) return [];
  const parsed = JSON.parse(raw) as { version?: unknown; accountKeys?: unknown } | null;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.accountKeys)) {
    throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Saved account logout state is unavailable');
  }
  return [...new Set(parsed.accountKeys.filter((key): key is string => parseDesktopAccountKey(key) !== null))];
}

/**
 * Read the saved-account vault and logout tombstones from a generic credential store
 * (same semantics as Desktop's `readAuthAccountVault`).
 */
export function readAuthAccountVaultFromStore(
  store: Pick<AuthVaultStore, 'read'>,
  options: { allowUnreadable?: boolean; recoverInvalidForExplicitLogin?: boolean } = {},
): AuthAccountVault {
  let raw: string | null;
  let tombstoneRaw: string | null;
  try {
    raw = store.read(AUTH_ACCOUNT_VAULT_KEY);
    tombstoneRaw = store.read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
  } catch {
    if (options.allowUnreadable) return emptyAuthAccountVault();
    throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Saved account credentials could not be read safely');
  }

  let tombstoneKeys: string[];
  try {
    tombstoneKeys = parseLogoutTombstonesRaw(tombstoneRaw);
  } catch (error) {
    if (options.allowUnreadable || options.recoverInvalidForExplicitLogin) {
      tombstoneKeys = [];
    } else {
      throw error;
    }
  }

  if (raw === null) {
    const empty = emptyAuthAccountVault();
    if (tombstoneKeys.length > 0) empty.loggedOutAccountKeys = tombstoneKeys;
    return empty;
  }

  let stored: Record<string, unknown> | null = null;
  try {
    stored = JSON.parse(raw) as Record<string, unknown> | null;
  } catch {
    stored = null;
  }
  const validShape =
    stored !== null &&
    typeof stored === 'object' &&
    (stored.version === 1 || stored.version === AUTH_ACCOUNT_VAULT_VERSION) &&
    stored.resources !== null &&
    typeof stored.resources === 'object' &&
    !Array.isArray(stored.resources) &&
    stored.passports !== null &&
    typeof stored.passports === 'object' &&
    !Array.isArray(stored.passports);

  if (!validShape || !stored) {
    if (options.allowUnreadable || options.recoverInvalidForExplicitLogin) {
      const recovered = emptyAuthAccountVault();
      if (tombstoneKeys.length > 0) recovered.loggedOutAccountKeys = tombstoneKeys;
      return recovered;
    }
    throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Saved accounts are unavailable');
  }

  const resources: AuthAccountVault['resources'] = {};
  for (const [key, item] of Object.entries(stored.resources as Record<string, unknown>)) {
    if (!parseDesktopAccountKey(key) || !item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    if (
      (candidate.realm === 'cn' || candidate.realm === 'global') &&
      typeof candidate.refreshToken === 'string' &&
      candidate.refreshToken &&
      isStoredAccountMetadata(candidate.metadata)
    ) {
      resources[key] = {
        realm: candidate.realm,
        refreshToken: candidate.refreshToken,
        metadata: candidate.metadata,
        lastUsedAt: typeof candidate.lastUsedAt === 'number' && Number.isFinite(candidate.lastUsedAt)
          ? candidate.lastUsedAt
          : 0,
      };
    }
  }

  const passports: AuthAccountVault['passports'] = {};
  for (const [key, item] of Object.entries(stored.passports as Record<string, unknown>)) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    if (
      (candidate.realm === 'cn' || candidate.realm === 'global') &&
      typeof candidate.passportId === 'string' &&
      candidate.passportId &&
      typeof candidate.accountRefreshToken === 'string' &&
      candidate.accountRefreshToken &&
      Array.isArray(candidate.memberships)
    ) {
      passports[key] = {
        realm: candidate.realm,
        passportId: candidate.passportId,
        accountRefreshToken: candidate.accountRefreshToken,
        memberships: candidate.memberships.filter(isStoredAccountMetadata),
      };
    }
  }

  const storedLoggedOut = Array.isArray(stored.loggedOutAccountKeys)
    ? stored.loggedOutAccountKeys.filter((key): key is string => parseDesktopAccountKey(key) !== null)
    : [];
  const loggedOut = [...new Set([...storedLoggedOut, ...tombstoneKeys])];
  const rawActive = typeof stored.activeAccountKey === 'string' ? stored.activeAccountKey : null;
  const activeAccountKey = rawActive && resources[rawActive] && !loggedOut.includes(rawActive) ? rawActive : null;

  return {
    version: AUTH_ACCOUNT_VAULT_VERSION,
    activeAccountKey,
    resources,
    passports,
    ...(loggedOut.length > 0 ? { loggedOutAccountKeys: loggedOut } : {}),
    ...(typeof stored.signedOutAt === 'number' && Number.isFinite(stored.signedOutAt)
      ? { signedOutAt: stored.signedOutAt }
      : {}),
  };
}

/**
 * Persist tombstones first, then the legacy-v1-compatible aggregate vault,
 * restoring the previous tombstones if the aggregate write fails.
 * Returns a rollback function that restores both records to their pre-write state.
 */
export function writeAuthAccountVaultToStore(
  store: AuthVaultStore,
  vault: AuthAccountVault,
): () => void {
  const previousVaultRaw = store.read(AUTH_ACCOUNT_VAULT_KEY);
  const previousTombstonesRaw = store.read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
  const loggedOutKeys = [...loggedOutAccountKeySet(vault)];

  if (loggedOutKeys.length > 0) {
    store.write(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      JSON.stringify({ version: 1, accountKeys: loggedOutKeys }),
    );
  } else if (previousTombstonesRaw !== null) {
    store.remove(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
  }

  try {
    store.write(AUTH_ACCOUNT_VAULT_KEY, JSON.stringify({ ...vault, version: 1 }));
  } catch (error) {
    try {
      if (previousTombstonesRaw === null) store.remove(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
      else store.write(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousTombstonesRaw);
    } catch {
      // Surface the primary write failure.
    }
    throw error;
  }

  return () => {
    if (previousTombstonesRaw === null) store.remove(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
    else store.write(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousTombstonesRaw);
    if (previousVaultRaw === null) store.remove(AUTH_ACCOUNT_VAULT_KEY);
    else store.write(AUTH_ACCOUNT_VAULT_KEY, previousVaultRaw);
  };
}

export function writePassportSessionToVaultCore(
  vault: AuthAccountVault,
  input: {
    realm: AuthRegion;
    passportId: string;
    accountRefreshToken: string;
    memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
  },
): void {
  const key = passportVaultKey(input.realm, input.passportId);
  const previous = vault.passports[key];
  const loggedOutKeys = loggedOutAccountKeySet(vault);
  const memberships = (input.memberships ?? previous?.memberships ?? [])
    .map((membership) =>
      isStoredAccountMetadata(membership)
        ? membership
        : storedAccountMetadataFromMembership(membership, input.passportId),
    )
    .filter((membership) => !loggedOutKeys.has(accountVaultKey(input.realm, membership.membershipId)));
  vault.passports[key] = {
    realm: input.realm,
    passportId: input.passportId,
    accountRefreshToken: input.accountRefreshToken,
    memberships,
  };
  reconcileSavedAccountMetadata(vault, {
    realm: input.realm,
    passportId: input.passportId,
    memberships,
    passportMode: 'replace-passport',
  });
}

/**
 * Commit a freshly completed login's resource + optional passport session into `vault`
 * (same semantics as Desktop's `commitDesktopLoginSessions`).
 */
export function applyLoginCredentialsToVault(
  vault: AuthAccountVault,
  input: {
    pair: AuthTokenPair;
    realm: AuthRegion;
    passportId?: string;
    accountRefreshToken?: string | null;
    memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
    restoreLoggedOutAccount?: boolean;
  },
): void {
  const targetAccountKey = accountVaultKey(input.realm, input.pair.membership.id);
  const passportId = input.passportId ?? input.pair.membership.passportId;
  if (!passportId) {
    if (input.restoreLoggedOutAccount) restoreLoggedOutVaultAccount(vault, targetAccountKey);
    delete vault.signedOutAt;
    return;
  }
  writeResourceSessionToVault(vault, input.pair, input.realm, passportId, {
    restoreLoggedOutAccount: input.restoreLoggedOutAccount,
  });
  if (input.accountRefreshToken) {
    writePassportSessionToVaultCore(vault, {
      realm: input.realm,
      passportId,
      accountRefreshToken: input.accountRefreshToken,
      memberships: input.memberships && input.memberships.length > 0 ? input.memberships : [input.pair.membership],
    });
  }
}

export function bindResourcePairToSavedAccountCore(
  pair: AuthTokenPair,
  realm: AuthRegion,
  metadata: StoredAccountMetadata,
): AuthTokenPair {
  if (
    accountVaultKey(realm, pair.membership.id) !== accountVaultKey(realm, metadata.membershipId) ||
    (pair.membership.passportId !== undefined && pair.membership.passportId !== metadata.passportId)
  ) {
    throw new AuthApiError(
      'INVALID_RESPONSE',
      502,
      'Refreshed resource session does not match the selected saved account',
    );
  }
  return pair.membership.passportId
    ? pair
    : { ...pair, membership: { ...pair.membership, passportId: metadata.passportId } };
}

export function listSavedAccountsFromVault(
  vault: AuthAccountVault,
  activeAccountKey: string | null,
  mutationAllowed: boolean,
): DesktopAccountSwitcherSnapshot {
  const loggedOutKeys = loggedOutAccountKeySet(vault);
  const byKey = new Map<string, StoredAccountMetadata>();
  for (const [key, resource] of Object.entries(vault.resources)) {
    if (!loggedOutKeys.has(key)) byKey.set(key, resource.metadata);
  }
  for (const passport of Object.values(vault.passports)) {
    for (const membership of passport.memberships) {
      const key = accountVaultKey(passport.realm, membership.membershipId);
      if (!loggedOutKeys.has(key) && !byKey.has(key)) byKey.set(key, membership);
    }
  }
  const accounts: DesktopSavedAccount[] = [...byKey.entries()]
    .map(([accountKey, metadata]) => ({
      accountKey,
      displayName: metadata.displayName || metadata.email || 'Cindy',
      email: metadata.email,
      avatarUrl: metadata.avatarUrl,
      kind: metadata.kind,
      orgName: metadata.orgName,
      orgLogoUrl: metadata.orgLogoUrl,
      isCurrent: accountKey === activeAccountKey,
    }))
    .sort((left, right) => {
      if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1;
      const leftUsed = vault.resources[left.accountKey]?.lastUsedAt ?? 0;
      const rightUsed = vault.resources[right.accountKey]?.lastUsedAt ?? 0;
      return rightUsed - leftUsed || left.displayName.localeCompare(right.displayName);
    });
  return { accounts, mutationAllowed };
}

/**
 * Shared Passport renewal & membership sync core (docs/host/client-mode-account-switch.md §8.4, §9.6):
 * 1. Read vault snapshot outside the lock.
 * 2. Refresh each saved passport outside the lock, and IMMEDIATELY persist the rotated
 *    `accountRefreshToken` before fetching memberships (Passport tokens have no replay grace window).
 * 3. Fetch updated memberships outside the lock, then persist them via `replacePassportIfCurrent`,
 *    which acquires the lock, re-reads the vault, and writes only if the rotated token is still current.
 */
export async function syncSavedAccountsCore(ports: {
  readVault(): AuthAccountVault;
  refreshPassport(passport: StoredPassportSession): Promise<{
    accountToken: string;
    expectedAccountRefreshToken: string;
    accountRefreshToken: string;
    /** Set true when `refreshPassport` itself already persisted the rotated token under lock. */
    tokenPersisted?: boolean;
  }>;
  getMemberships(realm: AuthRegion, accountToken: string): Promise<AccountMembership[]>;
  replacePassportIfCurrent(input: {
    realm: AuthRegion;
    passportId: string;
    expectedAccountRefreshToken: string;
    accountRefreshToken: string;
    memberships?: AccountMembership[];
  }): Promise<'stored' | 'stale' | 'write-failed'>;
  onTransientError?(realm: AuthRegion, error: unknown): void;
}): Promise<void> {
  const initial = ports.readVault();
  for (const passport of Object.values(initial.passports)) {
    try {
      const pair = await ports.refreshPassport(passport);
      if (!pair.tokenPersisted) {
        const tokenStored = await ports.replacePassportIfCurrent({
          realm: passport.realm,
          passportId: passport.passportId,
          expectedAccountRefreshToken: pair.expectedAccountRefreshToken,
          accountRefreshToken: pair.accountRefreshToken,
        });
        if (tokenStored === 'write-failed') {
          throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Could not persist rotated passport session');
        }
        if (tokenStored === 'stale') {
          continue;
        }
      }
      const memberships = await ports.getMemberships(passport.realm, pair.accountToken);
      const stored = await ports.replacePassportIfCurrent({
        realm: passport.realm,
        passportId: passport.passportId,
        expectedAccountRefreshToken: pair.accountRefreshToken,
        accountRefreshToken: pair.accountRefreshToken,
        memberships,
      });
      if (stored === 'write-failed') {
        throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Could not persist rotated passport session');
      }
    } catch (error) {
      if (!isDefinitiveRefreshError(error)) {
        ports.onTransientError?.(passport.realm, error);
      }
    }
  }
}

/**
 * Compare-and-swap a rotated Resource token inside a locked vault mutation,
 * without marking the account active (used by Host switch preflight step 2).
 */
export function replaceResourceSessionInVault(
  vault: AuthAccountVault,
  input: {
    accountKey: string;
    expectedRefreshToken: string;
    pair: AuthTokenPair;
    realm: AuthRegion;
    passportId: string;
  },
): 'stored' | 'stale' | 'missing' {
  const current = vault.resources[input.accountKey];
  if (!current) return 'missing';
  if (current.refreshToken !== input.expectedRefreshToken) return 'stale';
  writeResourceSessionToVault(vault, input.pair, input.realm, input.passportId, { markActive: false });
  return 'stored';
}

/**
 * Compare-and-swap a rotated Passport token inside a locked vault mutation.
 */
export function replacePassportSessionInVault(
  vault: AuthAccountVault,
  input: {
    realm: AuthRegion;
    passportId: string;
    expectedAccountRefreshToken: string;
    accountRefreshToken: string;
    memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
  },
): 'stored' | 'stale' {
  const key = passportVaultKey(input.realm, input.passportId);
  if (vault.passports[key]?.accountRefreshToken !== input.expectedAccountRefreshToken) {
    return 'stale';
  }
  writePassportSessionToVaultCore(vault, input);
  return 'stored';
}

/** Remove a saved Resource session only when the vault still holds one of the proven-rejected tokens. */
export function removeRejectedResourceSessionInVault(
  vault: AuthAccountVault,
  input: { accountKey: string; rejectedRefreshTokens: readonly string[] },
): 'removed' | 'stale' | 'missing' {
  const current = vault.resources[input.accountKey];
  if (!current) return 'missing';
  if (!input.rejectedRefreshTokens.includes(current.refreshToken)) return 'stale';
  delete vault.resources[input.accountKey];
  if (vault.activeAccountKey === input.accountKey) vault.activeAccountKey = null;
  return 'removed';
}

/**
 * Resolve the ownerId recorded by the persisted account vault or session for a profile.
 * Returns `{ ownerId, accountKey, realm, passportId }` when determinable without network.
 */
export function readStoredActiveAccountFromVault(
  store: Pick<AuthVaultStore, 'read'>,
): { ownerId: string; accountKey: string; realm: AuthRegion; passportId: string } | null {
  try {
    const vault = readAuthAccountVaultFromStore(store, { allowUnreadable: true });
    if (!vault.activeAccountKey) return null;
    const resource = vault.resources[vault.activeAccountKey];
    if (!resource) return null;
    return {
      ownerId: resource.metadata.membershipId,
      accountKey: vault.activeAccountKey,
      realm: resource.realm,
      passportId: resource.metadata.passportId,
    };
  } catch {
    return null;
  }
}
