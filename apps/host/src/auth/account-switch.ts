/**
 * Host-side saved-account listing, Passport sync, and single-writer account switching
 * (docs/host/client-mode-account-switch.md §§2, 3.1, 3.5, 7, 8, 9).
 *
 * Key invariants:
 * - Network requests (resource refresh, passport refresh, membership sync) run OUTSIDE
 *   the cross-process vault lock; writes re-read and compare-and-swap inside the lock (§8.4).
 * - Switch preflights account B (obtain fresh tokens, write rotated B tokens to vault
 *   without marking active, check region, read-only check Skill projection boundary)
 *   BEFORE `runOwnerBoundary.begin()`; any preflight failure leaves account A untouched (§8.1, §8.2).
 * - Running turns without `interruptConfirmed: true` are refused with fixed code
 *   `RUNNING_TURNS_CONFIRMATION_REQUIRED` before any mutation (§8.5).
 * - Failures after `begin()` follow three tiers (§8.2):
 *   - Tier 2(a): owner commit to B failed → session & vault rolled back to A, reopen A.
 *   - Tier 2(b): owner committed to B, opening B runtime failed → FIRST restore session &
 *     vault activeAccountKey to A (preserving B's rotated token in vault), SECOND reconcile
 *     owner back to A via scoped capability, THIRD reopen A.
 *   - Tier 3: reopening A also failed → session stays A on disk, runtime enters `error`
 *     with fixed `hostUnavailable` reason code (S5), `auth_changed` is still emitted.
 * - Both success and failure emit `auth_changed` so windows never hang on "switching…".
 */
import {
  accountVaultKey,
  AuthApiError,
  passportVaultKey,
  type AccountMembership,
  type AuthMembership,
  type AuthRegion,
  type AuthTokenPair,
  type StoredAccountMetadata,
} from '@cindy/auth-client';
import type { DesktopAccountSwitcherSnapshot } from '../../../desktop/src/shared/authIpc.ts';
import { parseDesktopAccountKey } from '../../../desktop/src/shared/authIpc.ts';
import type { HostStartFailureReason } from '../../../desktop/src/shared/hostStartFailure.ts';
import { isLoggedOutVaultAccount } from '../../../desktop/src/main/authAccountLogoutPolicy.ts';
import {
  applyLoginCredentialsToVault,
  bindResourcePairToSavedAccountCore,
  listSavedAccountsFromVault,
  readAuthAccountVaultFromStore,
  removeRejectedResourceSessionInVault,
  replacePassportSessionInVault,
  replaceResourceSessionInVault,
  syncSavedAccountsCore,
  writeAuthAccountVaultToStore,
  type AuthVaultStore,
} from '../../../desktop/src/main/authAccountVaultCore.ts';
import type { GhostSkillProjectionBoundaryState } from '../../../desktop/src/main/authBoundaryQuarantine.ts';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.ts';
import { isDefinitiveRefreshError } from '../../../desktop/src/main/authRefreshError.ts';
import { runRefreshWithReplacementRetry } from '../../../desktop/src/main/authRefreshFailure.ts';
import {
  commitLoginSessionAndOwner,
  reconcileHostSkillProjectionOwner,
  withHostOwnerCommit,
} from '../agent/skill-projection-owner.ts';
import { classifyHostStartFailure } from '../start-failure.ts';
import { serializeHostSession } from './device-identity.mjs';
import {
  HOST_REFRESH_REPLACEMENT_RECHECK_DELAYS_MS,
  HOST_REFRESH_REPLACEMENT_RETRY_LIMIT,
} from './refresh.mjs';
import { assertHostSessionRegion } from './region-policy.ts';

export const RUNNING_TURNS_CONFIRMATION_REQUIRED = 'RUNNING_TURNS_CONFIRMATION_REQUIRED';

const FIXED_ERROR_CODE_RE = /^[A-Z0-9_]{2,64}$/;

/** Sanitized error thrown by Host account operations; carries only fixed codes (S5). */
export class HostAccountError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly interruptedRunningTasks: boolean;

  constructor(code: string, statusCode: number, options?: { interruptedRunningTasks?: boolean }) {
    const safeCode = FIXED_ERROR_CODE_RE.test(code) ? code : 'ACCOUNT_SWITCH_FAILED';
    super(safeCode);
    this.name = 'HostAccountError';
    this.code = safeCode;
    this.statusCode = statusCode;
    this.interruptedRunningTasks = options?.interruptedRunningTasks === true;
  }
}

export interface HostAccountAuthClient {
  refresh(refreshToken: string): Promise<AuthTokenPair>;
  refreshAccount(accountRefreshToken: string): Promise<{ accountToken: string; accountRefreshToken: string }>;
  getAccountMemberships(accountToken: string): Promise<AccountMembership[]>;
  exchangeAccountMembership(accountToken: string, membershipId: string): Promise<AuthTokenPair>;
  logout?(accessToken: string): Promise<void>;
}

export interface HostActiveAccountInfo {
  readonly ownerId: string;
  readonly realm: AuthRegion;
}

export interface HostAccountSwitcherDeps {
  readonly userDataDir: string;
  readonly packageRegion: AuthRegion;
  readonly getDeviceId: () => string;
  readonly openStore: () => Promise<AuthVaultStore>;
  readonly withVaultLock: <T>(task: () => Promise<T>) => Promise<T>;
  readonly createAuthClient: (realm: AuthRegion) => HostAccountAuthClient;
  readonly isProfileHeld: () => boolean | Promise<boolean>;
  readonly isLogoutInFlight: () => boolean;
  readonly isLoginCommitSealed: () => boolean;
  readonly hasActiveRuntime: () => boolean;
  readonly hasRunningTurns: () => boolean;
  readonly getCurrentAccount: () => HostActiveAccountInfo | null;
  readonly readProjectionBoundaryState: () => GhostSkillProjectionBoundaryState | null;
  readonly runBoundary: <T>(steps: {
    beforeDispose?: () => Promise<unknown> | unknown;
    dispose: () => Promise<void>;
    afterDispose: () => Promise<T>;
  }) => Promise<{ result: T | undefined; errors: unknown[] }>;
  /** Hold app-session boundary pending during Tier 2(b) rollback teardown/reconcile before reopening A. */
  readonly withAppSessionBoundary?: <T>(task: () => Promise<T>) => Promise<T>;
  readonly beforeDispose: () => Promise<void>;
  readonly disposeRuntime: () => Promise<void>;
  readonly activateRuntime: (input: {
    ownerId: string;
    realm: AuthRegion;
    pair: AuthTokenPair;
  }) => Promise<void>;
  readonly reopenPreviousRuntime: (input: {
    ownerId: string;
    realm: AuthRegion;
  }) => Promise<void>;
  readonly commitVolatileCloud: (ownerId: string) => void;
  readonly enterErrorState: (reason: HostStartFailureReason) => void;
  readonly clearUnavailable: () => void;
  readonly clearEvents: () => void;
  readonly publishAuthChanged: () => void;
  /** Re-enable owner HTTP/WS requests when recovering from an invalidated/signed-out state (§3.5). */
  readonly resumeOwnerRequests?: () => void;
  readonly commitOwner?: typeof withHostOwnerCommit;
  readonly reconcileOwner?: typeof reconcileHostSkillProjectionOwner;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (level: 'info' | 'warn', message: string, fields?: Record<string, string | number | boolean>) => void;
}

function toFixedErrorCode(error: unknown, fallback = 'ACCOUNT_SWITCH_FAILED'): string {
  if (error instanceof HostAccountError && FIXED_ERROR_CODE_RE.test(error.code)) return error.code;
  if (error instanceof AuthApiError && FIXED_ERROR_CODE_RE.test(error.code)) return error.code;
  const classified = classifyHostStartFailure(error);
  if (classified && FIXED_ERROR_CODE_RE.test(classified)) return classified;
  return fallback;
}

function toHttpStatus(error: unknown, fallback = 409): number {
  if (error instanceof HostAccountError) return error.statusCode;
  if (error instanceof AuthApiError && error.statusCode >= 400 && error.statusCode < 600) {
    return error.statusCode;
  }
  return fallback;
}

async function requestResourceRefresh(
  client: HostAccountAuthClient,
  refreshToken: string,
): Promise<
  | { ok: true; status: 200; data: AuthTokenPair }
  | { ok: false; status: number; data: { error: { code: string } }; retryAt?: number; error: AuthApiError }
> {
  try {
    const pair = await client.refresh(refreshToken);
    return { ok: true, status: 200, data: pair };
  } catch (error) {
    if (error instanceof AuthApiError) {
      const safeCode = FIXED_ERROR_CODE_RE.test(error.code) ? error.code : 'AUTH_SERVICE_UNAVAILABLE';
      return {
        ok: false,
        status: error.statusCode,
        data: { error: { code: safeCode } },
        retryAt: error.retryAt,
        error: safeCode === error.code ? error : new AuthApiError(safeCode, error.statusCode, 'Auth service unavailable', error.retryAt),
      };
    }
    const wrapped = new AuthApiError('AUTH_SERVICE_UNAVAILABLE', 503, 'Auth service unavailable');
    return { ok: false, status: 503, data: { error: { code: wrapped.code } }, error: wrapped };
  }
}

export function createHostAccountSwitcher(deps: HostAccountSwitcherDeps) {
  let switchInFlight = false;
  let activeMutation: Promise<unknown> | null = null;
  // Shared per-passport single-flight renewal across syncAccounts() and preflightTargetAccount()
  // so concurrent callers never double-submit a single-use Passport accountRefreshToken, and the
  // rotated token is persisted under the vault lock BEFORE the flight resolves.
  const passportRefreshFlights = new Map<string, Promise<{ accountToken: string; accountRefreshToken: string }>>();
  const runWithOwnerCommit = deps.commitOwner ?? withHostOwnerCommit;
  const runReconcileOwner = deps.reconcileOwner ?? reconcileHostSkillProjectionOwner;

  const isBusy = () => switchInFlight || deps.isLogoutInFlight() || deps.isLoginCommitSealed();
  const waitForIdle = async (): Promise<void> => {
    while (activeMutation) {
      await activeMutation.catch(() => undefined);
    }
  };

  async function refreshPassportSingleFlight(
    store: AuthVaultStore,
    realm: AuthRegion,
    passportId: string,
  ): Promise<{ accountToken: string; accountRefreshToken: string }> {
    const key = passportVaultKey(realm, passportId);
    const existing = passportRefreshFlights.get(key);
    if (existing) return existing;

    const flight = (async () => {
      const latestBefore = readAuthAccountVaultFromStore(store);
      const currentPassport = latestBefore.passports[key];
      if (!currentPassport) {
        throw new AuthApiError('ACCOUNT_REAUTH_REQUIRED', 401, 'Saved passport session is missing');
      }
      const consumedToken = currentPassport.accountRefreshToken;
      const client = deps.createAuthClient(realm);
      const pair = await client.refreshAccount(consumedToken);
      // Persist rotated accountRefreshToken immediately under lock BEFORE returning (Passport tokens
      // have no replay grace window, so a later getMemberships/exchange failure must not lose it).
      try {
        await deps.withVaultLock(async () => {
          const latest = readAuthAccountVaultFromStore(store);
          const status = replacePassportSessionInVault(latest, {
            realm,
            passportId,
            expectedAccountRefreshToken: consumedToken,
            accountRefreshToken: pair.accountRefreshToken,
          });
          if (status === 'stored') {
            writeAuthAccountVaultToStore(store, latest);
          }
        });
      } catch {
        throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Could not persist rotated passport session');
      }
      return {
        accountToken: pair.accountToken,
        accountRefreshToken: pair.accountRefreshToken,
      };
    })();

    passportRefreshFlights.set(key, flight);
    try {
      return await flight;
    } finally {
      if (passportRefreshFlights.get(key) === flight) {
        passportRefreshFlights.delete(key);
      }
    }
  }

  async function listAccounts(): Promise<DesktopAccountSwitcherSnapshot> {
    const store = await deps.openStore();
    const vault = readAuthAccountVaultFromStore(store, { allowUnreadable: true });
    const current = deps.getCurrentAccount();
    const activeKey = current ? accountVaultKey(current.realm, current.ownerId) : null;
    const held = await deps.isProfileHeld();
    return listSavedAccountsFromVault(vault, activeKey, !held && !isBusy());
  }

  async function syncAccounts(): Promise<DesktopAccountSwitcherSnapshot> {
    if (await deps.isProfileHeld()) {
      throw new HostAccountError('HOST_PROFILE_IN_USE_BY_DESKTOP', 409);
    }
    const store = await deps.openStore();
    await syncSavedAccountsCore({
      readVault: () => readAuthAccountVaultFromStore(store),
      refreshPassport: async (passport) => {
        if (await deps.isProfileHeld()) {
          throw new HostAccountError('HOST_PROFILE_IN_USE_BY_DESKTOP', 409);
        }
        const pair = await refreshPassportSingleFlight(store, passport.realm, passport.passportId);
        return {
          accountToken: pair.accountToken,
          expectedAccountRefreshToken: pair.accountRefreshToken,
          accountRefreshToken: pair.accountRefreshToken,
          tokenPersisted: true,
        };
      },
      getMemberships: async (realm, accountToken) => {
        const client = deps.createAuthClient(realm);
        return client.getAccountMemberships(accountToken);
      },
      replacePassportIfCurrent: async (input) => {
        if (await deps.isProfileHeld()) return 'stale';
        return deps.withVaultLock(async () => {
          const vault = readAuthAccountVaultFromStore(store);
          const status = replacePassportSessionInVault(vault, input);
          if (status === 'stored') {
            writeAuthAccountVaultToStore(store, vault);
          }
          return status;
        });
      },
      onTransientError: (realm, error) => {
        deps.log?.('warn', 'host account membership sync failed transiently', {
          realm,
          code: toFixedErrorCode(error, 'AUTH_SERVICE_UNAVAILABLE'),
        });
      },
    });
    return listAccounts();
  }

  /**
   * Preflight target account B before `begin()`:
   * refresh saved Resource token (or fall back to Passport exchange), write rotated B
   * credentials back to the vault without marking active, check region & projection boundary.
   */
  async function preflightTargetAccount(
    store: AuthVaultStore,
    parsedKey: string,
    currentOwnerId: string | null,
  ): Promise<{ pair: AuthTokenPair; realm: AuthRegion; metadata: StoredAccountMetadata }> {
    let vault = readAuthAccountVaultFromStore(store);
    if (isLoggedOutVaultAccount(vault, parsedKey)) {
      throw new HostAccountError('ACCOUNT_NOT_FOUND', 404);
    }
    let resource: (typeof vault.resources)[string] | undefined = vault.resources[parsedKey];
    let metadata = resource?.metadata;
    let realm: AuthRegion | undefined = resource?.realm;
    if (!metadata || !realm) {
      for (const passport of Object.values(vault.passports)) {
        const candidate = passport.memberships.find(
          (m) => accountVaultKey(passport.realm, m.membershipId) === parsedKey,
        );
        if (candidate) {
          metadata = candidate;
          realm = passport.realm;
          break;
        }
      }
    }
    if (!metadata || !realm) {
      throw new HostAccountError('ACCOUNT_NOT_FOUND', 404);
    }

    const client = deps.createAuthClient(realm);
    let pair: AuthTokenPair | null = null;

    if (resource) {
      const initialToken = resource.refreshToken;
      const lastRefreshError: { value: AuthApiError | null } = { value: null };
      const run = await runRefreshWithReplacementRetry<AuthTokenPair | { error: { code: string } }>(initialToken, {
        doRefresh: async (token) => {
          const outcome = await requestResourceRefresh(client, token);
          if (!outcome.ok) lastRefreshError.value = outcome.error;
          return outcome;
        },
        readLatestStoredTokens: () => {
          try {
            const latest = readAuthAccountVaultFromStore(store, { allowUnreadable: true });
            return [latest.resources[parsedKey]?.refreshToken ?? null];
          } catch {
            return [];
          }
        },
        maxReplacementRetries: HOST_REFRESH_REPLACEMENT_RETRY_LIMIT,
        replacementRecheck: {
          delaysMs: HOST_REFRESH_REPLACEMENT_RECHECK_DELAYS_MS,
          sleep: deps.sleep,
        },
      });
      if (run.result.ok) {
        pair = bindResourcePairToSavedAccountCore(run.result.data as AuthTokenPair, realm, metadata);
        // Immediately persist B's rotated refresh token without changing active account or session (§8.1 step 2).
        const rotatedPair = pair;
        const consumedToken = run.requestedToken;
        await deps.withVaultLock(async () => {
          const latest = readAuthAccountVaultFromStore(store);
          const status = replaceResourceSessionInVault(latest, {
            accountKey: parsedKey,
            expectedRefreshToken: consumedToken,
            pair: rotatedPair,
            realm,
            passportId: rotatedPair.membership.passportId ?? metadata.passportId,
          });
          if (status === 'stored') writeAuthAccountVaultToStore(store, latest);
        });
      } else {
        const action = run.failureAction ?? { kind: 'transient-failure' };
        if (action.kind === 'definitive-failure') {
          await deps.withVaultLock(async () => {
            const latest = readAuthAccountVaultFromStore(store);
            const removed = removeRejectedResourceSessionInVault(latest, {
              accountKey: parsedKey,
              rejectedRefreshTokens: run.rejectedTokens,
            });
            if (removed === 'removed') writeAuthAccountVaultToStore(store, latest);
          });
          resource = undefined;
          vault = readAuthAccountVaultFromStore(store);
        } else if (action.kind === 'foreign-device') {
          // DEVICE_MISMATCH means this Resource session belongs to another device (e.g. Desktop's
          // device ID in a shared profile). Never delete the shared session from the vault
          // (authRefreshFailure.ts); refuse the switch and require Host-side re-login instead.
          throw new HostAccountError('ACCOUNT_REAUTH_REQUIRED', 401);
        } else {
          throw new HostAccountError(
            toFixedErrorCode(lastRefreshError.value, 'AUTH_SERVICE_UNAVAILABLE'),
            run.result.status >= 400 ? run.result.status : 503,
          );
        }
      }
    }

    if (!pair) {
      const passport = vault.passports[passportVaultKey(realm, metadata.passportId)];
      if (!passport) {
        throw new HostAccountError('ACCOUNT_REAUTH_REQUIRED', 401);
      }
      let accountPair: { accountToken: string; accountRefreshToken: string };
      try {
        // Share per-passport single-flight with syncAccounts() so concurrent callers never replay a
        // single-use Passport token; rotated accountRefreshToken is persisted under lock before resolve.
        accountPair = await refreshPassportSingleFlight(store, realm, passport.passportId);
      } catch (error) {
        if (isDefinitiveRefreshError(error)) {
          throw new HostAccountError('ACCOUNT_REAUTH_REQUIRED', 401);
        }
        throw new HostAccountError(toFixedErrorCode(error, 'AUTH_SERVICE_UNAVAILABLE'), toHttpStatus(error, 503));
      }

      let exchanged: AuthTokenPair;
      try {
        exchanged = await client.exchangeAccountMembership(accountPair.accountToken, metadata.membershipId);
      } catch (error) {
        throw new HostAccountError(toFixedErrorCode(error, 'ACCOUNT_REAUTH_REQUIRED'), toHttpStatus(error, 401));
      }
      pair = bindResourcePairToSavedAccountCore(exchanged, realm, metadata);
      const exchangedPair = pair;
      await deps.withVaultLock(async () => {
        const latest = readAuthAccountVaultFromStore(store);
        writeResourceSessionToVault(
          latest,
          exchangedPair,
          realm,
          exchangedPair.membership.passportId ?? metadata.passportId,
          { markActive: false },
        );
        writeAuthAccountVaultToStore(store, latest);
      });
    }

    // Read-only region check BEFORE begin() (§8.1 step 2).
    try {
      assertHostSessionRegion({
        packageRegion: deps.packageRegion,
        sessionRealm: realm,
        membershipKind: pair.membership.kind,
      });
    } catch {
      throw new HostAccountError('REGION_MISMATCH', 409);
    }

    // Read-only projection boundary check BEFORE begin() (§8.1 step 2).
    if (currentOwnerId) {
      const boundary = deps.readProjectionBoundaryState();
      if (!boundary || boundary.phase !== 'stable' || boundary.ownerId !== currentOwnerId) {
        throw new HostAccountError('PROJECTION_BOUNDARY_UNAVAILABLE', 409);
      }
    }

    return { pair, realm, metadata };
  }

  /**
   * Commit a verified account `pair` and bring up its runtime.
   * Shared by both `switchAccount()` (replacing active account A) and `login-flow`
   * completion (either replacing A via `runOwnerBoundary` or activating when signed-out / error).
   */
  async function commitAndActivateAccount(input: {
    store: AuthVaultStore;
    pair: AuthTokenPair;
    realm: AuthRegion;
    accountRefreshToken?: string | null;
    memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
    restoreLoggedOutAccount: boolean;
    hadRunningTurns: boolean;
    requireInterruptConfirm?: boolean;
    interruptConfirmed?: boolean;
    previousAccount: HostActiveAccountInfo | null;
    previousSessionRaw: string | null;
    recoverInvalidForExplicitLogin?: boolean;
  }): Promise<void> {
    let hadRunningTurns = input.hadRunningTurns;
    const nextOwnerId = input.pair.membership.id;
    const nextRecord = serializeHostSession(input.realm, input.pair.refreshToken, deps.getDeviceId());
    const previousOwnerId = input.previousAccount?.ownerId ?? null;
    // §8.2/§9.7: when recovering from startup error state (`previousAccount === null`), read the
    // on-disk projection boundary's recorded owner so its owner-scoped Skill roots are still revoked.
    const previousBoundaryOwnerId = (() => {
      if (previousOwnerId) return previousOwnerId;
      const boundary = deps.readProjectionBoundaryState();
      if (!boundary) return null;
      return boundary.phase === 'stable' ? boundary.ownerId : (boundary.previousOwnerId ?? null);
    })();
    const previousRealm = input.previousAccount?.realm ?? null;
    // Capture prior vault active/logout state BEFORE writeNextSessionAndOwner() mutates it so
    // error-state recovery (where `previousAccount` is null because activeOwner is null, yet
    // `previousSessionRaw` still holds account A's session) restores A cleanly on failure.
    const previousVaultSnapshot = (() => {
      try {
        const currentVault = readAuthAccountVaultFromStore(input.store, { allowUnreadable: true });
        return {
          activeAccountKey: input.previousAccount
            ? accountVaultKey(input.previousAccount.realm, input.previousAccount.ownerId)
            : currentVault.activeAccountKey,
          signedOutAt: currentVault.signedOutAt,
          loggedOutAccountKeys: currentVault.loggedOutAccountKeys ? [...currentVault.loggedOutAccountKeys] : undefined,
        };
      } catch {
        return {
          activeAccountKey: input.previousAccount
            ? accountVaultKey(input.previousAccount.realm, input.previousAccount.ownerId)
            : null,
          signedOutAt: undefined,
          loggedOutAccountKeys: undefined,
        };
      }
    })();

    const writeNextSessionAndOwner = async (): Promise<void> => {
      await runWithOwnerCommit(async (commitOwner) => {
        await commitLoginSessionAndOwner({
          userDataDir: deps.userDataDir,
          record: nextRecord,
          nextOwnerId,
          store: input.store,
          sessionKey: AUTH_SESSION_KEY,
          previousOwnerId: previousBoundaryOwnerId,
          withVaultLock: deps.withVaultLock,
          writeVault: () => {
            const vault = readAuthAccountVaultFromStore(input.store, {
              recoverInvalidForExplicitLogin: input.recoverInvalidForExplicitLogin,
            });
            const previousActive = vault.activeAccountKey;
            const previousSignedOutAt = vault.signedOutAt;
            const previousLoggedOut = vault.loggedOutAccountKeys ? [...vault.loggedOutAccountKeys] : undefined;
            applyLoginCredentialsToVault(vault, {
              pair: input.pair,
              realm: input.realm,
              passportId: input.pair.membership.passportId,
              accountRefreshToken: input.accountRefreshToken,
              memberships: input.memberships,
              restoreLoggedOutAccount: input.restoreLoggedOutAccount,
            });
            writeAuthAccountVaultToStore(input.store, vault);
            // Rollback restores activeAccountKey / signedOutAt while preserving B's rotated token in vault.resources (§9).
            return () => {
              const latest = readAuthAccountVaultFromStore(input.store, { allowUnreadable: true });
              latest.activeAccountKey = previousActive;
              if (previousSignedOutAt !== undefined) latest.signedOutAt = previousSignedOutAt;
              else delete latest.signedOutAt;
              if (previousLoggedOut) latest.loggedOutAccountKeys = previousLoggedOut;
              else delete latest.loggedOutAccountKeys;
              writeAuthAccountVaultToStore(input.store, latest);
            };
          },
          commitOwner,
        });
      });
    };

    const restoreSessionRecordToPrevious = async (): Promise<void> => {
      await deps.withVaultLock(async () => {
        if (input.previousSessionRaw === null) input.store.remove(AUTH_SESSION_KEY);
        else input.store.write(AUTH_SESSION_KEY, input.previousSessionRaw);
        try {
          const latest = readAuthAccountVaultFromStore(input.store, { allowUnreadable: true });
          latest.activeAccountKey = previousVaultSnapshot.activeAccountKey;
          if (previousVaultSnapshot.activeAccountKey) {
            delete latest.signedOutAt;
          } else if (previousVaultSnapshot.signedOutAt !== undefined) {
            latest.signedOutAt = previousVaultSnapshot.signedOutAt;
          } else {
            delete latest.signedOutAt;
          }
          if (previousVaultSnapshot.loggedOutAccountKeys) {
            latest.loggedOutAccountKeys = [...previousVaultSnapshot.loggedOutAccountKeys];
          } else {
            delete latest.loggedOutAccountKeys;
          }
          writeAuthAccountVaultToStore(input.store, latest);
        } catch {
          // Keep session record rollback authoritative even if vault cannot be rewritten.
        }
      });
    };

    type BoundaryFinalization =
      | { readonly kind: 'success' }
      | { readonly kind: 'rolled-back'; readonly error: HostAccountError }
      | { readonly kind: 'error'; readonly error: HostAccountError };

    const runWithAppBoundary = <T>(task: () => Promise<T>): Promise<T> =>
      deps.withAppSessionBoundary ? deps.withAppSessionBoundary(task) : task();

    const fallIntoTier3Error = async (error: unknown): Promise<BoundaryFinalization> => {
      const reason: HostStartFailureReason = classifyHostStartFailure(error) ?? 'HOST_START_FAILED';
      await runWithAppBoundary(async () => {
        try {
          await deps.disposeRuntime();
        } catch {
          // Best-effort cleanup before entering error state.
        }
        deps.enterErrorState(reason);
      });
      return {
        kind: 'error',
        error: new HostAccountError(reason, 409, { interruptedRunningTasks: hadRunningTurns }),
      };
    };

    const reopenPreviousOrError = async (
      primaryError: unknown,
      needsOwnerRollbackFromB: boolean,
    ): Promise<BoundaryFinalization> => {
      const primaryCode = toFixedErrorCode(primaryError, 'ACCOUNT_SWITCH_FAILED');
      if (!previousOwnerId || !previousRealm || input.previousSessionRaw === null) {
        return fallIntoTier3Error(primaryError);
      }

      try {
        if (needsOwnerRollbackFromB) {
          // §8.2 Tier 2(b) mandatory order inside app-session boundary:
          // dispose partial B -> FIRST restore session back to A -> SECOND commit owner back to A
          // -> commit volatile cloud session for A -> release boundary -> reopen A cleanly.
          await runWithAppBoundary(async () => {
            try { await deps.disposeRuntime(); } catch { /* ignore */ }
            await restoreSessionRecordToPrevious();
            await runReconcileOwner({
              userDataDir: deps.userDataDir,
              ownerId: previousOwnerId,
              previousOwnerId: nextOwnerId,
            });
            deps.commitVolatileCloud(previousOwnerId);
          });
        }
        await deps.reopenPreviousRuntime({ ownerId: previousOwnerId, realm: previousRealm });
      } catch (rollbackError) {
        deps.log?.('warn', 'account switch rollback to previous account failed', {
          code: toFixedErrorCode(rollbackError, 'HOST_START_FAILED'),
        });
        return fallIntoTier3Error(rollbackError);
      }

      return {
        kind: 'rolled-back',
        error: new HostAccountError(
          hadRunningTurns ? 'ACCOUNT_SWITCH_FAILED_INTERRUPTED' : primaryCode,
          409,
          { interruptedRunningTasks: hadRunningTurns },
        ),
      };
    };

    if (await deps.isProfileHeld()) {
      throw new HostAccountError('HOST_PROFILE_IN_USE_BY_DESKTOP', 409);
    }
    // Re-check running turns AFTER all async preflight/hold checks and synchronously before
    // entering runBoundary() (whose first synchronous step pauses input). Another window,
    // remote device, or schedule may have started turns while preflight was waiting on network.
    hadRunningTurns = deps.hasRunningTurns();
    if (input.requireInterruptConfirm && hadRunningTurns && input.interruptConfirmed !== true) {
      throw new HostAccountError(RUNNING_TURNS_CONFIRMATION_REQUIRED, 409);
    }

    // No active runtime (signed-out, invalidated, or error state — §3.5): skip runOwnerBoundary.
    if (!deps.hasActiveRuntime()) {
      await writeNextSessionAndOwner();
      deps.commitVolatileCloud(nextOwnerId);
      try {
        await deps.activateRuntime({ ownerId: nextOwnerId, realm: input.realm, pair: input.pair });
      } catch (error) {
        try { await deps.disposeRuntime(); } catch { /* ignore */ }
        // Roll back session, vault active key, and projection owner whenever a previous session
        // existed (including error-state recovery where activeOwner was null, so previousOwnerId
        // is null but previousSessionRaw still holds account A's valid session).
        await restoreSessionRecordToPrevious();
        if (
          input.previousSessionRaw !== null &&
          previousBoundaryOwnerId &&
          previousBoundaryOwnerId !== nextOwnerId
        ) {
          try {
            await runReconcileOwner({
              userDataDir: deps.userDataDir,
              ownerId: previousBoundaryOwnerId,
              previousOwnerId: nextOwnerId,
            });
          } catch (reconcileError) {
            deps.log?.('warn', 'failed to restore previous skill projection owner after recovery failure', {
              code: toFixedErrorCode(reconcileError, 'HOST_START_FAILED'),
            });
          }
        }
        const reason: HostStartFailureReason = classifyHostStartFailure(error) ?? 'HOST_START_FAILED';
        deps.enterErrorState(reason);
        deps.resumeOwnerRequests?.();
        deps.clearEvents();
        deps.publishAuthChanged();
        throw new HostAccountError(reason, 409);
      }
      deps.clearUnavailable();
      // §3.5: invalidateHostSession pauses owner requests without resuming; resume before auth_changed.
      deps.resumeOwnerRequests?.();
      deps.clearEvents();
      deps.publishAuthChanged();
      return;
    }

    type BoundaryCommitOutcome =
      | { readonly kind: 'committed-next' }
      | { readonly kind: 'reopen-previous'; readonly error: unknown }
      | { readonly kind: 'fatal'; readonly error: unknown };

    // Active runtime present: execute owner teardown + disk/owner commit inside runBoundary()
    // (which holds beginAppSessionBoundary + turn-ended suppression). Runtime activation /
    // rollback reopening runs AFTER runBoundary() releases app-session boundary pending so
    // ensureRuntime() (modelAccess, scheduler, startup queued input resume, IM, Orca, Remote
    // Daemon) runs identically to normal startup while server.pauseOwnerRequests() stays active
    // until activation/rollback settles and before publishAuthChanged() notifies windows.
    let outcome: BoundaryFinalization;
    let teardownErrors: unknown[] = [];
    try {
      const { result: commitPhase, errors } = await deps.runBoundary<BoundaryCommitOutcome>({
        beforeDispose: deps.beforeDispose,
        dispose: deps.disposeRuntime,
        afterDispose: async () => {
          // Phase 3a: commit B's session + vault + owner.
          try {
            await writeNextSessionAndOwner();
          } catch (commitError) {
            deps.log?.('warn', 'account switch commit failed before opening target runtime', {
              code: toFixedErrorCode(commitError, 'ACCOUNT_SWITCH_FAILED'),
            });
            if (!previousOwnerId || !previousRealm || input.previousSessionRaw === null) {
              return { kind: 'fatal', error: commitError };
            }
            try {
              // §8.2 Tier 2(a): session already rolled back to A; ensure boundary is stable for A
              // and bump volatile cloud session BEFORE releasing app-session boundary pending.
              await runReconcileOwner({
                userDataDir: deps.userDataDir,
                ownerId: previousOwnerId,
                previousOwnerId,
              });
              deps.commitVolatileCloud(previousOwnerId);
              return { kind: 'reopen-previous', error: commitError };
            } catch (reconcileError) {
              return { kind: 'fatal', error: reconcileError };
            }
          }
          deps.clearUnavailable();
          deps.commitVolatileCloud(nextOwnerId);
          return { kind: 'committed-next' };
        },
      });
      teardownErrors = errors;

      if (commitPhase?.kind === 'committed-next') {
        // Phase 3b (post-boundary, owner HTTP requests still paused): open B's runtime & database.
        try {
          await deps.activateRuntime({ ownerId: nextOwnerId, realm: input.realm, pair: input.pair });
          deps.clearUnavailable();
          outcome = { kind: 'success' };
        } catch (openError) {
          deps.log?.('warn', 'account switch target runtime failed to open; rolling back to previous account', {
            code: toFixedErrorCode(openError, 'HOST_DATABASE_UNAVAILABLE'),
          });
          outcome = await reopenPreviousOrError(openError, true);
        }
      } else if (commitPhase?.kind === 'reopen-previous') {
        outcome = await reopenPreviousOrError(commitPhase.error, false);
      } else {
        outcome = await fallIntoTier3Error(
          commitPhase?.kind === 'fatal' ? commitPhase.error : new Error('ACCOUNT_SWITCH_FAILED'),
        );
      }
    } finally {
      deps.resumeOwnerRequests?.();
    }

    if (outcome.kind === 'success') {
      // Target account B is already committed on disk and activated in-process. Never report
      // failure to callers (such as login-flow's commitOutcome, which would revoke B's active
      // access token via endRefusedSession) even if outgoing runtime teardown logged errors.
      if (teardownErrors.length > 0) {
        deps.log?.('warn', 'account switch succeeded with outgoing runtime teardown errors', {
          errorCount: teardownErrors.length,
        });
      }
      deps.clearEvents();
      deps.publishAuthChanged();
      return;
    }
    if (outcome.kind === 'rolled-back') {
      deps.publishAuthChanged();
      throw outcome.error;
    }
    deps.clearEvents();
    deps.publishAuthChanged();
    throw outcome.error;
  }

  async function switchAccount(input: {
    accountKey: unknown;
    interruptConfirmed?: boolean;
  }): Promise<{ switched: boolean }> {
    const parsedKey = parseDesktopAccountKey(input.accountKey);
    if (!parsedKey) throw new HostAccountError('INVALID_AUTH_ACTION', 400);
    if (await deps.isProfileHeld()) throw new HostAccountError('HOST_PROFILE_IN_USE_BY_DESKTOP', 409);
    if (isBusy()) throw new HostAccountError('AUTH_FLOW_SUPERSEDED', 409);

    const current = deps.getCurrentAccount();
    if (current && accountVaultKey(current.realm, current.ownerId) === parsedKey) {
      return { switched: false };
    }

    const hadRunningTurns = deps.hasRunningTurns();
    if (hadRunningTurns && input.interruptConfirmed !== true) {
      throw new HostAccountError(RUNNING_TURNS_CONFIRMATION_REQUIRED, 409);
    }

    switchInFlight = true;
    let run: Promise<{ switched: boolean }> | null = null;
    run = (async (): Promise<{ switched: boolean }> => {
      try {
        const store = await deps.openStore();
        const previousSessionRaw = store.read(AUTH_SESSION_KEY);
        // Step 2: preflight B BEFORE begin() — A stays completely untouched on failure.
        const { pair, realm } = await preflightTargetAccount(store, parsedKey, current?.ownerId ?? null);

        await commitAndActivateAccount({
          store,
          pair,
          realm,
          restoreLoggedOutAccount: false,
          hadRunningTurns,
          requireInterruptConfirm: true,
          interruptConfirmed: input.interruptConfirmed,
          previousAccount: current,
          previousSessionRaw,
        });
        return { switched: true };
      } finally {
        switchInFlight = false;
        if (activeMutation === run) activeMutation = null;
      }
    })();
    activeMutation = run;
    return run;
  }

  /** Called by `login-flow.ts` when an in-Host login completes with `{ status: 'ok' }`. */
  async function adoptCompletedLogin(input: {
    outcome: Extract<{ status: 'ok' } & AuthTokenPair & { accountRefreshToken?: string | null }, { status: 'ok' }>;
    realm: AuthRegion;
    accountRefreshToken?: string | null;
    memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
  }): Promise<void> {
    if (await deps.isProfileHeld()) throw new HostAccountError('HOST_PROFILE_IN_USE_BY_DESKTOP', 409);
    if (switchInFlight || deps.isLogoutInFlight()) throw new HostAccountError('AUTH_FLOW_SUPERSEDED', 409);
    switchInFlight = true;
    let run: Promise<void> | null = null;
    run = (async (): Promise<void> => {
      try {
        const store = await deps.openStore();
        const current = deps.getCurrentAccount();
        const previousSessionRaw = store.read(AUTH_SESSION_KEY);
        const hadRunningTurns = deps.hasRunningTurns();
        await commitAndActivateAccount({
          store,
          pair: input.outcome,
          realm: input.realm,
          accountRefreshToken: input.accountRefreshToken ?? input.outcome.accountRefreshToken ?? null,
          memberships: input.memberships ?? [input.outcome.membership],
          restoreLoggedOutAccount: true,
          hadRunningTurns,
          previousAccount: current,
          previousSessionRaw,
          recoverInvalidForExplicitLogin: true,
        });
      } finally {
        switchInFlight = false;
        if (activeMutation === run) activeMutation = null;
      }
    })();
    activeMutation = run;
    return run;
  }

  return {
    listAccounts,
    syncAccounts,
    switchAccount,
    adoptCompletedLogin,
    isBusy,
    waitForIdle,
  };
}
