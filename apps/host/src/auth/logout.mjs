/**
 * Host logout: revoke server-side and clear the shared local records.
 *
 * Same meaning as the Desktop action — one device identity, one account — so a
 * host logout also ends the Desktop session. Local records are still cleared if
 * the server call fails, because a rotated/invalid token is not a reason to keep
 * a dead session on disk.
 */

import { parseAuthSessionRecord, accountVaultKey } from '@cindy/auth-client';
import { removeLoggedOutVaultAccount } from '../../../desktop/src/main/authAccountLogoutPolicy.js';

import {
  AUTH_SESSION_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  LEGACY_ACCOUNT_REFRESH_TOKEN_KEY,
  LEGACY_REFRESH_TOKEN_KEY,
  LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
} from '../../../desktop/src/main/authCredentialKeys.ts';

/**
 * @param {{
 *   ownerId?: string, passportId?: string,
 *   store: {read(key: string): string | null, write(key: string, value: string): void, remove(key: string): void},
 *   refresh(refreshToken: string): Promise<{accessToken: string, refreshToken?: string}>,
 *   logout(accessToken: string): Promise<void>,
 * }} deps
 * @returns {Promise<{signedOut: true, serverRevoked: boolean, detail?: string}>}
 */
function readLogoutVaultAndTombstones(store) {
  const raw = store.read(AUTH_ACCOUNT_VAULT_KEY);
  const vault = raw ? JSON.parse(raw) : { version: 1, activeAccountKey: null, resources: {}, passports: {} };
  if (![1, 2].includes(vault.version) || !vault.resources || !vault.passports) throw new Error('Saved accounts are unavailable');
  const tombstoneRaw = store.read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
  const tombstones = tombstoneRaw ? JSON.parse(tombstoneRaw) : { version: 1, accountKeys: [] };
  if (tombstones.version !== 1 || !Array.isArray(tombstones.accountKeys)) throw new Error('Saved account logout state is unavailable');
  vault.loggedOutAccountKeys = [...new Set([...(vault.loggedOutAccountKeys ?? []), ...tombstones.accountKeys])];
  return vault;
}

/**
 * Resolve the logged-out account's ownerId/passportId from the saved vault by exact
 * `(realm, refreshToken)` match when `accountUser` is cleared (e.g. startup error state — §9.7).
 * Never falls back to `vault.activeAccountKey` before attempting `refresh()`: after a partial
 * rollback `activeAccountKey` may still name another account.
 */
function resolveExactOwnerFromVaultForSession(vault, record) {
  for (const resource of Object.values(vault.resources ?? {})) {
    if (resource?.realm === record.realm && resource?.refreshToken === record.refreshToken && resource?.metadata?.membershipId) {
      return { ownerId: resource.metadata.membershipId, passportId: resource.metadata.passportId || '' };
    }
  }
  return null;
}

/**
 * Last-resort offline fallback when `ownerId` was omitted, no exact token matched, AND
 * `refresh()` failed: only infer from `vault.activeAccountKey` if that realm has a single
 * unambiguous saved resource matching `activeAccountKey`.
 */
function resolveUnambiguousFallbackOwnerFromVault(vault, record) {
  const realmResources = Object.values(vault.resources ?? {}).filter(
    (resource) => resource?.realm === record.realm && resource?.metadata?.membershipId,
  );
  if (realmResources.length !== 1) return null;
  const active = vault.activeAccountKey ? vault.resources?.[vault.activeAccountKey] : null;
  if (active && active === realmResources[0]) {
    return { ownerId: active.metadata.membershipId, passportId: active.metadata.passportId || '' };
  }
  return null;
}

function persistLogoutTombstone(store, vault, { realm, ownerId, passportId }) {
  const key = accountVaultKey(realm, ownerId);
  removeLoggedOutVaultAccount(vault, {
    accountKey: key,
    realm,
    passportId: passportId || vault.resources[key]?.metadata?.passportId || '',
  });
  vault.signedOutAt = Date.now();
  store.write(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, JSON.stringify({ version: 1, accountKeys: vault.loggedOutAccountKeys }));
  store.write(AUTH_ACCOUNT_VAULT_KEY, JSON.stringify({ ...vault, version: 1 }));
}

/**
 * @param {{
 *   ownerId?: string, passportId?: string,
 *   store: {read(key: string): string | null, write(key: string, value: string): void, remove(key: string): void},
 *   refresh(refreshToken: string): Promise<{accessToken: string, refreshToken?: string, membership?: {id?: string, passportId?: string}}>,
 *   logout(accessToken: string): Promise<void>,
 * }} deps
 * @returns {Promise<{signedOut: true, serverRevoked: boolean, detail?: string}>}
 */
export async function logoutHostSession(deps) {
  const record = parseAuthSessionRecord(deps.store.read(AUTH_SESSION_KEY));
  let tombstoneWritten = false;
  let resolvedOwnerId = deps.ownerId;
  let resolvedPassportId = deps.passportId;

  // Persist the same tombstone Desktop observes before removing compatibility
  // records. Otherwise opening Desktop restores the supposedly signed-out user.
  // In startup error state `deps.ownerId` may be absent; infer from exact token match (§9.7).
  if (record) {
    const vault = readLogoutVaultAndTombstones(deps.store);
    if (!resolvedOwnerId) {
      const exact = resolveExactOwnerFromVaultForSession(vault, record);
      if (exact) {
        resolvedOwnerId = exact.ownerId;
        resolvedPassportId = resolvedPassportId || exact.passportId;
      }
    }
    if (resolvedOwnerId) {
      persistLogoutTombstone(deps.store, vault, {
        realm: record.realm,
        ownerId: resolvedOwnerId,
        passportId: resolvedPassportId,
      });
      tombstoneWritten = true;
    }
  }
  let serverRevoked = false;
  let detail;

  if (record) {
    try {
      const tokens = await deps.refresh(record.refreshToken);
      if (!tombstoneWritten && tokens?.membership?.id) {
        const vault = readLogoutVaultAndTombstones(deps.store);
        persistLogoutTombstone(deps.store, vault, {
          realm: record.realm,
          ownerId: tokens.membership.id,
          passportId: tokens.membership.passportId || resolvedPassportId,
        });
        tombstoneWritten = true;
      }
      if (tokens.accessToken) {
        await deps.logout(tokens.accessToken);
        serverRevoked = true;
      } else {
        detail = 'refresh returned no access token';
      }
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    if (!tombstoneWritten) {
      const vault = readLogoutVaultAndTombstones(deps.store);
      const fallback = resolveUnambiguousFallbackOwnerFromVault(vault, record);
      if (fallback) {
        persistLogoutTombstone(deps.store, vault, {
          realm: record.realm,
          ownerId: fallback.ownerId,
          passportId: fallback.passportId,
        });
        tombstoneWritten = true;
      }
    }
  } else {
    detail = 'no stored session';
  }

  deps.store.remove(AUTH_SESSION_KEY);
  for (const key of [LEGACY_RESOURCE_REFRESH_TOKEN_KEY, LEGACY_ACCOUNT_REFRESH_TOKEN_KEY, LEGACY_REFRESH_TOKEN_KEY]) {
    deps.store.remove(key);
  }
  return { signedOut: true, serverRevoked, ...(detail ? { detail } : {}) };
}
