import fs from 'node:fs';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import {
  GUEST_ADOPTION_DECISION_REQUIRED, GUEST_ADOPTION_FAILED, GUEST_ADOPTION_FAILED_MESSAGE,
  GUEST_ADOPTION_WAITING_MESSAGE, type GuestAdoptionOffer, type GuestAdoptionPhase, type GuestAdoptionRequest,
} from '../../../desktop/src/shared/guestAdoption.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  GuestAdoptionStepError, guestAdoptionFailureCode, inspectGuestAdoptionOffer, parseGuestAdoptionRecord,
  resolveGuestAdoption, type GuestAdoptionCoreDeps, type GuestAdoptionResolution,
} from '../../../desktop/src/main/guestAdoptionCore.js';
import {
  copyGuestOwnerFiles, countOwnerMemoryFiles, discardGuestOwnerFileCopies, forgetGuestOwnerFileCopies,
} from '../../../desktop/src/main/guestAdoptionFiles.js';
import { isGuestAdoptionTargetDbEmpty, readGuestAdoptionDbSummary } from '../../../desktop/src/main/localDb/guestAdoptionSnapshot.js';
import { readModelVisibilityAdoption } from '../../../desktop/src/main/localDb/modelVisibilityAdoption.js';
import {
  adoptLocalProfileDatabase, createProductionLocalProfileDataMigrationDeps, hasPendingLocalProfileDatabasePublication,
  localProfileDatabasePath, readLocalProfileDataOwner, recoverLocalProfileDatabasePublication,
  reserveLocalProfileDataOwnerDetailed, type LocalProfileDataMigrationDeps, type LocalProfileDataMigrationFs,
} from '../../../desktop/src/main/localProfileDataMigration.js';
import {
  claimLocalNativeProviderAuthWithoutTransfer, inspectLocalNativeProviderAuthTransfer, migrateLocalNativeProviderAuthBindings,
} from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { hasPendingLocalProviderKeys } from '../../../desktop/src/main/secrets/localProviderKeyAdoption.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { wrapMigrationFs } from './local-profile-adoption.ts';

const GUEST_ADOPTION_RECORD_FILE = 'guest-adoption.json';
const STALE_OWNER_MESSAGE = 'local database owner changed while initialization was in progress';
const DEFAULT_STARTUP_FALLBACK_DELAY_MS = 15_000;

export type HostGuestAdoptionPrepareResult =
  | { readonly kind: 'proceed' }
  | { readonly kind: 'decision-required' }
  | { readonly kind: 'failed'; readonly message: string };

export type HostGuestAdoptionEnsureResult =
  | { readonly ready: true }
  | { readonly ready: false; readonly guestAdoption: GuestAdoptionOffer }
  | { readonly ready: false; readonly error: { readonly code: string; readonly message: string } };

export interface HostGuestAdoptionProgressEvent {
  readonly phase: GuestAdoptionPhase;
  readonly fraction: number;
  readonly resumed: boolean;
}

export interface HostGuestAdoptionDepsOptions {
  readonly userDataDir: string;
  readonly dbFilePrefix?: string;
  readonly assertWritable: () => void;
  readonly isOwnerDbOpen: (ownerId: string) => boolean;
  readonly migrationFs?: LocalProfileDataMigrationFs;
  readonly copyOwnerFiles?: typeof copyGuestOwnerFiles;
  readonly discardOwnerFiles?: typeof discardGuestOwnerFileCopies;
  readonly forgetOwnerFiles?: typeof forgetGuestOwnerFileCopies;
  readonly inspectNativeSubscriptions?: (ownerId: string) => number | null;
  readonly transferNativeSubscriptions?: (ownerId: string) => boolean;
  readonly keepNativeSubscriptionsWithGuest?: (ownerId: string) => void;
  readonly now?: () => number;
}

export interface HostGuestAdoptionCoordinatorPorts {
  readonly getUserDataDir: () => string;
  readonly dbFilePrefix?: string;
  readonly isUnattended?: () => boolean;
  readonly startupFallbackDelayMs?: number;
  readonly scheduleTimer?: (fn: () => void, ms: number) => () => void;
  readonly waitForStartup?: () => Promise<void>;
  readonly isOwnerRuntimeReady: (ownerId: string) => boolean;
  readonly isAwaitingOwner: (ownerId: string) => boolean;
  readonly isOwnerDbOpen: (ownerId: string) => boolean;
  readonly assertWritableForClient: (ownerId: string) => void;
  readonly activateDeferredCloudRuntime: (ownerId: string) => Promise<void>;
  readonly resumeStagedProviderKeys?: (ownerId: string, assertWritable: () => void) => Promise<void>;
  readonly adoptIntoEmptyOpenCloudRuntime?: (
    ownerId: string,
    runAdoption: (assertBoundaryWritable: () => void) => Promise<GuestAdoptionResolution>,
  ) => Promise<GuestAdoptionResolution>;
  readonly onDecisionSettled?: (ownerId: string) => void;
  readonly log?: {
    info?: (message: string, fields?: Record<string, unknown>) => void;
    warn?: (message: string, fields?: Record<string, unknown>) => void;
  };
  readonly createDeps?: (assertWritable: () => void, isOwnerDbOpen?: (ownerId: string) => boolean) => GuestAdoptionCoreDeps;
}

const isWritable = (assertWritable: () => void): boolean => {
  try { assertWritable(); return true; } catch { return false; }
};
const fail = (code: string, message: string): HostGuestAdoptionEnsureResult => ({ ready: false, error: { code, message } });

const createGuardedMigrationDeps = (
  userDataDir: string,
  dbFilePrefix: string,
  assertWritable: () => void,
  migrationFs?: LocalProfileDataMigrationFs,
): LocalProfileDataMigrationDeps => {
  const baseDeps = createProductionLocalProfileDataMigrationDeps(userDataDir, dbFilePrefix, () => isWritable(assertWritable));
  return {
    ...baseDeps,
    fs: wrapMigrationFs(migrationFs ?? baseDeps.fs, assertWritable),
    hasExclusiveSourceAccess: () => isWritable(assertWritable),
  };
};

export async function resumeStagedProviderKeyPublication(options: {
  readonly userDataDir: string;
  readonly dbFilePrefix?: string;
  readonly ownerId: string;
  readonly assertWritable: () => void;
}): Promise<void> {
  const { userDataDir, ownerId, assertWritable } = options;
  const deps = createGuardedMigrationDeps(userDataDir, options.dbFilePrefix ?? BRAND_IDENTITY.dbFilePrefix, assertWritable);
  try {
    const claim = readLocalProfileDataOwner(deps);
    if (claim.status !== 'claimed' || claim.ownerId !== ownerId) return;
    const targetDb = localProfileDatabasePath(deps, ownerId);
    if (!fs.existsSync(targetDb) || hasPendingLocalProfileDatabasePublication(ownerId, deps)) return;
    if (hasPendingLocalProviderKeys(targetDb, ownerId)) await adoptLocalProfileDatabase(ownerId, deps);
  } catch {
    assertWritable();
  }
}

export function createHostGuestAdoptionDeps(options: HostGuestAdoptionDepsOptions): GuestAdoptionCoreDeps {
  const { userDataDir, assertWritable } = options;
  const dbFilePrefix = options.dbFilePrefix ?? BRAND_IDENTITY.dbFilePrefix;
  const copyFiles = options.copyOwnerFiles ?? copyGuestOwnerFiles;
  const discardFiles = options.discardOwnerFiles ?? discardGuestOwnerFileCopies;
  const forgetFiles = options.forgetOwnerFiles ?? forgetGuestOwnerFileCopies;
  const migrationDeps = createGuardedMigrationDeps(userDataDir, dbFilePrefix, assertWritable, options.migrationFs);
  const recordPath = (ownerId: string) => ownerScopedPath(userDataDir, ownerId, GUEST_ADOPTION_RECORD_FILE);
  return {
    guestOwnerId: LOCAL_PROFILE_DATA_OWNER_ID,
    ownerDbPath: (ownerId) => localProfileDatabasePath(migrationDeps, ownerId),
    fileExists: (file) => fs.existsSync(file),
    readRecord: (ownerId) => readAtomicFileSync(recordPath(ownerId), { repair: false }),
    writeRecord: (ownerId, contents) => {
      assertWritable();
      fs.mkdirSync(ownerScopedPath(userDataDir, ownerId), { recursive: true });
      atomicWriteFileSync(recordPath(ownerId), contents, { durable: true });
    },
    readGuestDataOwner: () => readLocalProfileDataOwner(migrationDeps),
    readDbSummary: readGuestAdoptionDbSummary,
    isDbEmpty: (dbFile) => readModelVisibilityAdoption(dbFile) !== 'adopted' && isGuestAdoptionTargetDbEmpty(dbFile),
    isDatabaseAdopted: (ownerId) => readModelVisibilityAdoption(localProfileDatabasePath(migrationDeps, ownerId)) === 'adopted',
    hasPendingDatabasePublication: (ownerId) => hasPendingLocalProfileDatabasePublication(ownerId, migrationDeps),
    isOwnerDbOpen: options.isOwnerDbOpen,
    countMemoryFiles: (ownerId) => countOwnerMemoryFiles(userDataDir, ownerId),
    copyOwnerFiles: (from, to, selection) => { assertWritable(); return copyFiles(userDataDir, from, to, selection, assertWritable); },
    discardCopiedOwnerFiles: (ownerId) => { assertWritable(); return discardFiles(userDataDir, ownerId, assertWritable); },
    forgetCopiedOwnerFiles: (ownerId) => { assertWritable(); return forgetFiles(userDataDir, ownerId, assertWritable); },
    inspectNativeSubscriptions: (ownerId) => {
      if (options.inspectNativeSubscriptions) return options.inspectNativeSubscriptions(ownerId);
      configureUserDataDir(userDataDir);
      return inspectLocalNativeProviderAuthTransfer(ownerId)?.length ?? null;
    },
    transferNativeSubscriptions: (ownerId) => {
      assertWritable();
      if (options.transferNativeSubscriptions) return options.transferNativeSubscriptions(ownerId);
      configureUserDataDir(userDataDir);
      migrateLocalNativeProviderAuthBindings(ownerId);
      return inspectLocalNativeProviderAuthTransfer(ownerId)?.length === 0;
    },
    keepNativeSubscriptionsWithGuest: (ownerId) => {
      assertWritable();
      if (options.keepNativeSubscriptionsWithGuest) { options.keepNativeSubscriptionsWithGuest(ownerId); return; }
      configureUserDataDir(userDataDir);
      claimLocalNativeProviderAuthWithoutTransfer(ownerId);
    },
    adoptDatabase: async (ownerId, adoptOptions) => {
      assertWritable();
      const sourceDb = localProfileDatabasePath(migrationDeps, LOCAL_PROFILE_DATA_OWNER_ID);
      const claim = readLocalProfileDataOwner(migrationDeps);
      if (fs.existsSync(sourceDb) && claim.status === 'unclaimed' && adoptOptions.selection?.customProviders !== false) {
        const reservation = reserveLocalProfileDataOwnerDetailed(ownerId, userDataDir, dbFilePrefix, true);
        if (reservation.status === 'owned-by-other') return { status: 'claimed-by-other-owner' };
        if (reservation.status === 'failed') return { status: 'failed', error: 'failed to reserve local profile owner' };
      }
      return adoptLocalProfileDatabase(ownerId, migrationDeps, adoptOptions);
    },
    recoverDatabasePublication: (ownerId) => { assertWritable(); return recoverLocalProfileDatabasePublication(ownerId, migrationDeps); },
    now: options.now ?? (() => Date.now()),
  };
}

export function createHostGuestAdoptionCoordinator(ports: HostGuestAdoptionCoordinatorPorts) {
  let tail: Promise<void> = Promise.resolve();
  let clientCapability: 'unknown' | 'supported' | 'legacy' = 'unknown';
  let awaitingOwnerId: string | null = null;
  let recoveryPending = false;
  let cancelTimer: (() => void) | null = null;
  let disposed = false;

  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const operation = tail.then(run);
    tail = operation.then(() => undefined, () => undefined);
    return operation;
  };
  const cancelStartupFallback = () => {
    cancelTimer?.();
    cancelTimer = null;
  };
  const buildDeps = (assertWritable: () => void, isOwnerDbOpen = ports.isOwnerDbOpen): GuestAdoptionCoreDeps =>
    ports.createDeps?.(assertWritable, isOwnerDbOpen) ?? createHostGuestAdoptionDeps({
      userDataDir: ports.getUserDataDir(),
      dbFilePrefix: ports.dbFilePrefix,
      assertWritable,
      isOwnerDbOpen,
    });

  const activateCleanOpenOwner = (ownerId: string, reason: string) => {
    cancelStartupFallback();
    void serialize(async () => {
      if (disposed || recoveryPending || awaitingOwnerId !== ownerId || !ports.isAwaitingOwner(ownerId)) return;
      awaitingOwnerId = null;
      ports.log?.info?.('opening clean cloud runtime without local adoption', { ownerId, reason });
      try { await ports.activateDeferredCloudRuntime(ownerId); }
      catch (error) {
        if (ports.isAwaitingOwner(ownerId)) awaitingOwnerId = ownerId;
        ports.log?.warn?.('deferred clean cloud runtime activation failed', {
          ownerId, reason, error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };

  const scheduleStartupFallback = (ownerId: string) => {
    cancelStartupFallback();
    if (disposed || recoveryPending || clientCapability === 'supported') return;
    if (clientCapability === 'legacy') { activateCleanOpenOwner(ownerId, 'legacy-desktop'); return; }
    const delayMs = ports.startupFallbackDelayMs ?? DEFAULT_STARTUP_FALLBACK_DELAY_MS;
    const onFire = () => {
      cancelTimer = null;
      activateCleanOpenOwner(ownerId, 'no-desktop-attached');
    };
    if (ports.scheduleTimer) {
      cancelTimer = ports.scheduleTimer(onFire, delayMs);
      return;
    }
    const timer = setTimeout(onFire, delayMs);
    timer.unref?.();
    cancelTimer = () => clearTimeout(timer);
  };

  const onClientAttachment = (supportsGuestAdoption: boolean) => {
    if (supportsGuestAdoption) {
      clientCapability = 'supported';
      cancelStartupFallback();
      return;
    }
    if (clientCapability === 'unknown') clientCapability = 'legacy';
    if (clientCapability === 'legacy' && awaitingOwnerId && !recoveryPending) {
      activateCleanOpenOwner(awaitingOwnerId, 'legacy-desktop');
    }
  };

  const shouldDeferDefaultBot = (ownerId: string | null): boolean => {
    if (!ownerId || ownerId === LOCAL_PROFILE_DATA_OWNER_ID) return false;
    try {
      const deps = buildDeps(() => {}, () => false);
      return inspectGuestAdoptionOffer(deps, ownerId) !== null;
    } catch {
      return false;
    }
  };

  const prepareCloudOwner = (
    ownerId: string,
    assertWritable: () => void,
    options?: { readonly startup?: boolean },
  ): Promise<HostGuestAdoptionPrepareResult> =>
    serialize(async () => {
      cancelStartupFallback();
      awaitingOwnerId = null;
      recoveryPending = false;
      const normalized = ownerId.trim();
      if (!normalized || normalized === LOCAL_PROFILE_DATA_OWNER_ID) return { kind: 'proceed' };
      assertWritable();
      const deps = buildDeps(assertWritable);
      if (deps.readGuestDataOwner().status === 'unreadable'
        && (!deps.fileExists(deps.ownerDbPath(normalized)) || deps.hasPendingDatabasePublication(normalized))) {
        return { kind: 'failed', message: 'local profile owner marker is unreadable' };
      }
      const existingRecord = parseGuestAdoptionRecord(deps.readRecord(normalized));
      if (!existingRecord) {
        await (ports.resumeStagedProviderKeys
          ?? ((id, writable) => resumeStagedProviderKeyPublication({
            userDataDir: ports.getUserDataDir(), dbFilePrefix: ports.dbFilePrefix, ownerId: id, assertWritable: writable,
          })))(normalized, assertWritable);
      }
      let resolution: GuestAdoptionResolution;
      try {
        resolution = await resolveGuestAdoption(deps, normalized, undefined);
      } catch (error) {
        assertWritable();
        if (existingRecord?.status === 'adopting' && error instanceof GuestAdoptionStepError) {
          ports.log?.warn?.('resumed guest adoption failed at startup; deferring to user recovery prompt', {
            ownerId: normalized, step: error.step, code: error.code,
          });
          awaitingOwnerId = normalized;
          recoveryPending = true;
          return { kind: 'decision-required' };
        }
        return { kind: 'failed', message: `local profile database adoption failed: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (resolution.kind === 'decision-required') {
        if (ports.isUnattended?.() === true || clientCapability === 'legacy') {
          ports.log?.info?.('skipping blocking guest adoption prompt; opening clean cloud database', {
            ownerId: normalized, reason: ports.isUnattended?.() === true ? 'unattended' : 'legacy-desktop',
          });
          return { kind: 'proceed' };
        }
        awaitingOwnerId = normalized;
        if (options?.startup) scheduleStartupFallback(normalized);
        return { kind: 'decision-required' };
      }
      if (resolution.kind === 'publication-recovery-failed') {
        return { kind: 'failed', message: `unfinished local database publication could not be recovered (${resolution.code})` };
      }
      if (resolution.kind === 'adopted') ports.log?.info?.('local profile database adopted for cloud owner', { ownerId: normalized });
      return { kind: 'proceed' };
    });

  const ensureReadyForClient = async (
    ownerId: string,
    request: GuestAdoptionRequest | undefined,
    onProgress?: (progress: HostGuestAdoptionProgressEvent) => void,
  ): Promise<HostGuestAdoptionEnsureResult> => {
    const normalized = ownerId.trim();
    if (!normalized || normalized !== ownerId) return fail('DB_INIT_FAILED', 'invalid userId');
    clientCapability = 'supported';
    cancelStartupFallback();
    await ports.waitForStartup?.();
    return serialize(async () => {
      const readyOpen = ports.isOwnerRuntimeReady(normalized);
      const awaiting = ports.isAwaitingOwner(normalized);
      if (!readyOpen && !awaiting) return fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
      const assertWritable = () => ports.assertWritableForClient(normalized);
      if (readyOpen) {
        if (normalized === LOCAL_PROFILE_DATA_OWNER_ID) return { ready: true };
        let offer: GuestAdoptionOffer | null = null;
        try { offer = inspectGuestAdoptionOffer(buildDeps(assertWritable, () => false), normalized); }
        catch { return { ready: true }; }
        if (!offer) return { ready: true };
        if (!request) return { ready: false, guestAdoption: offer };
        if ('observe' in request) return { ready: false, guestAdoption: offer };
        if (request.accept === false) {
          try {
            assertWritable();
            await resolveGuestAdoption(buildDeps(assertWritable, () => false), normalized, request);
          } catch (error) {
            if (!isWritable(assertWritable) || !ports.isOwnerRuntimeReady(normalized)) return fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
            return fail(GUEST_ADOPTION_FAILED, GUEST_ADOPTION_FAILED_MESSAGE);
          }
          ports.onDecisionSettled?.(normalized);
          return { ready: true };
        }
        if (!ports.adoptIntoEmptyOpenCloudRuntime) return { ready: true };
        let openResolution: GuestAdoptionResolution;
        try {
          openResolution = await ports.adoptIntoEmptyOpenCloudRuntime(normalized, (assertBoundaryWritable) =>
            resolveGuestAdoption(
              buildDeps(assertBoundaryWritable),
              normalized,
              request,
              (phase, fraction, resumed) => onProgress?.({ phase, fraction, resumed }),
            ));
        } catch (error) {
          if (!isWritable(assertWritable) && !ports.isAwaitingOwner(normalized)) return fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
          awaitingOwnerId = normalized;
          recoveryPending = parseGuestAdoptionRecord(buildDeps(() => {}, () => false).readRecord(normalized))?.status === 'adopting';
          ports.log?.warn?.('guest content adoption into empty cloud runtime failed', {
            ownerId: normalized,
            step: error instanceof GuestAdoptionStepError ? error.step : 'unexpected',
            code: guestAdoptionFailureCode(error),
          });
          return fail(GUEST_ADOPTION_FAILED, GUEST_ADOPTION_FAILED_MESSAGE);
        }
        if (openResolution.kind === 'publication-recovery-failed') {
          if (ports.isAwaitingOwner(normalized)) { awaitingOwnerId = normalized; recoveryPending = true; }
          return fail('DB_INIT_FAILED', 'unfinished local database publication could not be recovered');
        }
        ports.onDecisionSettled?.(normalized);
        return ports.isOwnerRuntimeReady(normalized) ? { ready: true } : fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
      }
      try { assertWritable(); } catch (error) {
        return fail('DB_INIT_FAILED', error instanceof Error ? error.message : String(error));
      }
      let resolution: GuestAdoptionResolution;
      try {
        resolution = await resolveGuestAdoption(
          buildDeps(assertWritable),
          normalized,
          request,
          (phase, fraction, resumed) => onProgress?.({ phase, fraction, resumed }),
        );
      } catch (error) {
        if (!isWritable(assertWritable) || !ports.isAwaitingOwner(normalized)) return fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
        ports.log?.warn?.('guest content adoption failed; waiting for retry or skip', {
          ownerId: normalized,
          step: error instanceof GuestAdoptionStepError ? error.step : 'unexpected',
          code: guestAdoptionFailureCode(error),
        });
        return fail(GUEST_ADOPTION_FAILED, GUEST_ADOPTION_FAILED_MESSAGE);
      }
      if (resolution.kind === 'decision-required') return { ready: false, guestAdoption: resolution.offer };
      if (resolution.kind === 'waiting') return fail(GUEST_ADOPTION_DECISION_REQUIRED, GUEST_ADOPTION_WAITING_MESSAGE);
      if (resolution.kind === 'publication-recovery-failed') {
        ports.log?.warn?.('unfinished target database publication could not be recovered', { ownerId: normalized, code: resolution.code });
        return fail('DB_INIT_FAILED', 'unfinished local database publication could not be recovered');
      }
      if (resolution.kind === 'adopted') ports.log?.info?.('local profile database adopted for cloud owner', { ownerId: normalized });
      awaitingOwnerId = null;
      recoveryPending = false;
      try {
        await ports.activateDeferredCloudRuntime(normalized);
      } catch (error) {
        if (ports.isAwaitingOwner(normalized)) awaitingOwnerId = normalized;
        return fail('DB_INIT_FAILED', error instanceof Error ? error.message : String(error));
      }
      ports.onDecisionSettled?.(normalized);
      return ports.isOwnerRuntimeReady(normalized) ? { ready: true } : fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
    });
  };

  const reset = () => {
    cancelStartupFallback();
    awaitingOwnerId = null;
    recoveryPending = false;
  };
  const dispose = () => {
    disposed = true;
    reset();
  };

  return { prepareCloudOwner, ensureReadyForClient, onClientAttachment, shouldDeferDefaultBot, reset, dispose };
}

export async function runHostEmptyCloudAdoptionBoundary<T>(ports: {
  readonly ownerId: string;
  readonly beginHandoff: () => Promise<() => void>;
  readonly freezeOwnerRequests: () => void;
  readonly resumeOwnerRequests: () => void;
  readonly runBoundary: (steps: {
    beforeDispose: () => Promise<void>;
    dispose: () => Promise<void>;
    afterDispose: () => Promise<T>;
  }) => Promise<{ result: T | undefined; errors: unknown[] }>;
  readonly beforeDispose: () => Promise<void>;
  readonly disposeRuntime: () => Promise<void>;
  readonly restoreAuth: () => void;
  readonly markAwaitingOnError: () => void;
  readonly runAdoption: () => Promise<T>;
  readonly keepClosed?: (result: T) => boolean;
  readonly reopenRuntime: () => Promise<void>;
  readonly onReopened?: () => void;
}): Promise<T> {
  const handoff = await ports.beginHandoff();
  let boundaryReleased = false;
  const releaseBoundary = () => {
    if (boundaryReleased) return;
    boundaryReleased = true;
    handoff();
  };
  ports.freezeOwnerRequests();
  let adoptionError: unknown;
  let hasAdoptionError = false;
  try {
    const { result } = await ports.runBoundary({
      beforeDispose: ports.beforeDispose,
      dispose: ports.disposeRuntime,
      afterDispose: async () => {
        ports.restoreAuth();
        try { return await ports.runAdoption(); }
        catch (error) {
          adoptionError = error;
          hasAdoptionError = true;
          ports.markAwaitingOnError();
          throw error;
        }
      },
    });
    if (hasAdoptionError) throw adoptionError;
    if (result !== undefined && ports.keepClosed?.(result)) {
      ports.markAwaitingOnError();
      return result;
    }
    releaseBoundary();
    await ports.reopenRuntime();
    if (!result) throw new Error('local profile database adoption did not complete');
    return result;
  } finally {
    ports.resumeOwnerRequests();
    releaseBoundary();
    ports.onReopened?.();
  }
}
