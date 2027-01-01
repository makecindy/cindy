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
import { classifyHostStartFailure, readTemporarySignInFailure } from '../start-failure.ts';
import { serializeHostSession } from './device-identity.mjs';
import {
  HOST_REFRESH_REPLACEMENT_RECHECK_DELAYS_MS,
  HOST_REFRESH_REPLACEMENT_RETRY_LIMIT,
} from './refresh.mjs';
import { assertHostSessionRegion } from './region-policy.ts';
import { assertRequestCurrent } from '../agent/profile-hold.ts';
import {
  prepareExplicitLoginRecovery,
  type ExplicitLoginRecoveryHandle,
  type RecoverableAuthStore,
} from './unreadable-login-recovery.ts';

export const RUNNING_TURNS_CONFIRMATION_REQUIRED = 'RUNNING_TURNS_CONFIRMATION_REQUIRED';

const FIXED_ERROR_CODE_RE = /^[A-Z0-9_]{2,64}$/;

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
  readonly openStore: () => Promise<RecoverableAuthStore>;
  readonly withVaultLock: <T>(task: () => Promise<T>) => Promise<T>;
  readonly createAuthClient: (realm: AuthRegion) => HostAccountAuthClient;
  readonly isProfileHeld: () => boolean | Promise<boolean>;
  readonly isLogoutInFlight: () => boolean;
  readonly isLoginCommitSealed: () => boolean;
  readonly hasActiveRuntime: () => boolean;
  readonly hasSharedExecution?: () => boolean;
  readonly hasRunningTurns: () => boolean;
  readonly getCurrentAccount: () => HostActiveAccountInfo | null;
  readonly readProjectionBoundaryState: () => GhostSkillProjectionBoundaryState | null;
  readonly runBoundary: <T>(steps: {
    shouldRun?: () => boolean;
    beforeDispose?: () => Promise<unknown> | unknown;
    dispose: () => Promise<void>;
    afterDispose: () => Promise<T>;
  }) => Promise<{ result: T | undefined; errors: unknown[] }>;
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
  readonly persistCloudSessionMode?: () => Promise<void> | void;
  readonly enterErrorState: (reason: HostStartFailureReason, retryAt?: number) => void;
  readonly clearUnavailable: () => void;
  readonly clearEvents: () => void;
  readonly publishAuthChanged: () => void;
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

    try {
      assertHostSessionRegion({
        packageRegion: deps.packageRegion,
        sessionRealm: realm,
        membershipKind: pair.membership.kind,
      });
    } catch {
      throw new HostAccountError('REGION_MISMATCH', 409);
    }

    if (currentOwnerId) {
      const boundary = deps.readProjectionBoundaryState();
      if (!boundary || boundary.phase !== 'stable' || boundary.ownerId !== currentOwnerId) {
        throw new HostAccountError('PROJECTION_BOUNDARY_UNAVAILABLE', 409);
      }
    }

    return { pair, realm, metadata };
  }

  function checkSharedExecution(check?: () => void) {
    if (check) check();
    else if (deps.hasSharedExecution?.()) throw new HostAccountError(RUNNING_TURNS_CONFIRMATION_REQUIRED, 409);
  }

  async function commitAndActivateAccount(input: {
    store: RecoverableAuthStore;
    pair: AuthTokenPair;
    realm: AuthRegion;
    accountRefreshToken?: string | null;
    memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
    restoreLoggedOutAccount: boolean;
    hadRunningTurns: boolean;
    requireInterruptConfirm?: boolean;
    checkSharedExecution?: () => void;
    interruptConfirmed?: boolean;
    previousAccount: HostActiveAccountInfo | null;
    previousSessionRaw: string | null;
    recoverInvalidForExplicitLogin?: boolean;
  }): Promise<void> {
    let hadRunningTurns = input.hadRunningTurns;
    const nextOwnerId = input.pair.membership.id;
    const nextRecord = serializeHostSession(input.realm, input.pair.refreshToken, deps.getDeviceId());
    const previousOwnerId = input.previousAccount?.ownerId ?? null;
    const previousBoundaryOwnerId = (() => {
      if (previousOwnerId) return previousOwnerId;
      const boundary = deps.readProjectionBoundaryState();
      if (!boundary) return null;
      return boundary.phase === 'stable' ? boundary.ownerId : (boundary.previousOwnerId ?? null);
    })();
    const previousRealm = input.previousAccount?.realm ?? null;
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

    const explicitRecovery: { handle: ExplicitLoginRecoveryHandle | null } = { handle: null };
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
          skipPreviousSessionRead: input.recoverInvalidForExplicitLogin === true,
          writeVault: () => {
            if (input.recoverInvalidForExplicitLogin) {
              const recovery = prepareExplicitLoginRecovery(input.store, deps.log);
              explicitRecovery.handle = recovery;
              try {
                applyLoginCredentialsToVault(recovery.baseVault, {
                  pair: input.pair,
                  realm: input.realm,
                  passportId: input.pair.membership.passportId,
                  accountRefreshToken: input.accountRefreshToken,
                  memberships: recovery.tombstonesUnreadable ? [input.pair.membership] : input.memberships,
                  restoreLoggedOutAccount: input.restoreLoggedOutAccount,
                });
                recovery.replaceVaultAndTombstones(recovery.baseVault);
              } catch (error) {
                recovery.rollback();
                explicitRecovery.handle = null;
                throw error;
              }
              return () => {
                recovery.rollback();
                explicitRecovery.handle = null;
              };
            }
            const vault = readAuthAccountVaultFromStore(input.store, {
              recoverInvalidForExplicitLogin: false,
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
        if (explicitRecovery.handle?.recovered) {
          explicitRecovery.handle.rollback();
          explicitRecovery.handle = null;
          return;
        }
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
        }
        deps.enterErrorState(reason, readTemporarySignInFailure(error)?.retryAt);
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
        if (needsOwnerRollbackFromB && explicitRecovery.handle?.recovered) {
          try {
            await runWithAppBoundary(async () => {
              try { await deps.disposeRuntime(); } catch { }
              await restoreSessionRecordToPrevious();
              if (previousBoundaryOwnerId && previousBoundaryOwnerId !== nextOwnerId) {
                try {
                  await runReconcileOwner({
                    userDataDir: deps.userDataDir,
                    ownerId: previousBoundaryOwnerId,
                    previousOwnerId: nextOwnerId,
                  });
                } catch {
                }
              }
            });
          } catch {
          }
        }
        return fallIntoTier3Error(primaryError);
      }

      try {
        if (needsOwnerRollbackFromB) {
          await runWithAppBoundary(async () => {
            try { await deps.disposeRuntime(); } catch { }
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
    const checkImpact = () => {
      checkSharedExecution(input.checkSharedExecution);
      const local = deps.hasRunningTurns();
      if (input.requireInterruptConfirm && local && input.interruptConfirmed !== true) {
        throw new HostAccountError(RUNNING_TURNS_CONFIRMATION_REQUIRED, 409);
      }
      hadRunningTurns = local || !!deps.hasSharedExecution?.();
      return true;
    };
    checkImpact();

    if (!deps.hasActiveRuntime()) {
      await writeNextSessionAndOwner();
      deps.commitVolatileCloud(nextOwnerId);
      try {
        await deps.activateRuntime({ ownerId: nextOwnerId, realm: input.realm, pair: input.pair });
        await deps.persistCloudSessionMode?.();
      } catch (error) {
        try { await deps.disposeRuntime(); } catch { }
        const wasRecovered = explicitRecovery.handle?.recovered === true;
        await restoreSessionRecordToPrevious();
        if (
          (input.previousSessionRaw !== null || wasRecovered) &&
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
        deps.enterErrorState(reason, readTemporarySignInFailure(error)?.retryAt);
        deps.resumeOwnerRequests?.();
        deps.clearEvents();
        deps.publishAuthChanged();
        throw new HostAccountError(reason, 409);
      }
      explicitRecovery.handle?.finalizeSuccess();
      deps.clearUnavailable();
      deps.resumeOwnerRequests?.();
      deps.clearEvents();
      deps.publishAuthChanged();
      return;
    }

    type BoundaryCommitOutcome =
      | { readonly kind: 'committed-next' }
      | { readonly kind: 'reopen-previous'; readonly error: unknown }
      | { readonly kind: 'fatal'; readonly error: unknown };

    let outcome: BoundaryFinalization;
    let teardownErrors: unknown[] = [];
    let rejectedBeforeStop = false;
    try {
      const { result: commitPhase, errors } = await deps.runBoundary<BoundaryCommitOutcome>({
        shouldRun: () => {
          rejectedBeforeStop = true;
          checkImpact();
          rejectedBeforeStop = false;
          return true;
        },
        beforeDispose: deps.beforeDispose,
        dispose: deps.disposeRuntime,
        afterDispose: async () => {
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
        try {
          await deps.activateRuntime({ ownerId: nextOwnerId, realm: input.realm, pair: input.pair });
          await deps.persistCloudSessionMode?.();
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
      if (!rejectedBeforeStop) deps.resumeOwnerRequests?.();
    }

    if (outcome.kind === 'success') {
      explicitRecovery.handle?.finalizeSuccess();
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
    checkSharedExecution?: () => void;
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

    checkSharedExecution(input.checkSharedExecution);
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
        const { pair, realm } = await preflightTargetAccount(store, parsedKey, current?.ownerId ?? null);
        assertRequestCurrent();

        await commitAndActivateAccount({
          store,
          pair,
          realm,
          restoreLoggedOutAccount: false,
          hadRunningTurns,
          requireInterruptConfirm: true,
          checkSharedExecution: input.checkSharedExecution,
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

  async function adoptCompletedLogin(input: {
    checkSharedExecution?: () => void;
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
        const previousSessionRaw = (() => {
          if (store.readDetailed) {
            const read = store.readDetailed(AUTH_SESSION_KEY);
            return read.status === 'ok' ? read.value : null;
          }
          try {
            return store.read(AUTH_SESSION_KEY);
          } catch {
            return null;
          }
        })();
        const hadRunningTurns = deps.hasRunningTurns();
        await commitAndActivateAccount({
          store,
          pair: input.outcome,
          realm: input.realm,
          accountRefreshToken: input.accountRefreshToken ?? input.outcome.accountRefreshToken ?? null,
          memberships: input.memberships ?? [input.outcome.membership],
          checkSharedExecution: input.checkSharedExecution,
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
