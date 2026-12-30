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
  readonly hasNativeClient?: () => boolean;
  readonly startupFallbackDelayMs?: number;
  readonly scheduleTimer?: (fn: () => void, ms: number) => () => void;
  readonly waitForStartup?: () => Promise<void>;
  readonly isOwnerRuntimeReady: (ownerId: string) => boolean;
  readonly isAwaitingOwner: (ownerId: string) => boolean;
  readonly isOwnerDbOpen: (ownerId: string) => boolean;
  readonly assertWritableForClient: (ownerId: string) => void;
  readonly captureWritableGuard?: (ownerId: string) => () => void;
  readonly activateDeferredCloudRuntime: (ownerId: string) => Promise<void>;
  readonly adoptIntoEmptyOpenCloudRuntime?: (
    ownerId: string,
    runAdoption: (assertBoundaryWritable: () => void) => Promise<GuestAdoptionResolution>,
    afterBoundaryReleased?: () => Promise<void>,
  ) => Promise<GuestAdoptionResolution>;
  readonly onDecisionSettled?: (ownerId: string) => void;
  readonly log?: {
    info?: (message: string, fields?: Record<string, unknown>) => void;
    warn?: (message: string, fields?: Record<string, unknown>) => void;
  };
  readonly createDeps?: (assertWritable: () => void, isOwnerDbOpen?: (ownerId: string) => boolean) => GuestAdoptionCoreDeps;
}

export function wrapMigrationFs(
  base: LocalProfileDataMigrationFs,
  assertWritable: () => void,
): LocalProfileDataMigrationFs {
  return {
    pathExists: (file) => base.pathExists(file),
    readFile: (file) => base.readFile(file),
    readDir: (directory) => base.readDir(directory),
    backupDatabase: async (source, target, onProgress) => {
      assertWritable();
      await base.backupDatabase(source, target, onProgress);
      assertWritable();
    },
    link: async (source, target) => {
      assertWritable();
      await base.link(source, target);
    },
    copyNoReplace: async (source, target, providerKeyBatch) => {
      assertWritable();
      await base.copyNoReplace(source, target, providerKeyBatch);
    },
    removeIfExists: async (file) => {
      assertWritable();
      await base.removeIfExists(file);
    },
    ...(base.pruneDatabase
      ? {
          pruneDatabase: async (file, selection, onProgress) => {
            assertWritable();
            await base.pruneDatabase!(file, selection, onProgress);
            assertWritable();
          },
        }
      : {}),
    ...(base.consolidateDatabase
      ? {
          consolidateDatabase: async (file) => {
            assertWritable();
            await base.consolidateDatabase!(file);
          },
        }
      : {}),
    ...(base.rename
      ? {
          rename: async (source, target) => {
            assertWritable();
            await base.rename!(source, target);
          },
        }
      : {}),
  };
}

const isWritable = (assertWritable: () => void): boolean => {
  try { assertWritable(); return true; } catch { return false; }
};
const fail = (code: string, message: string): HostGuestAdoptionEnsureResult => ({ ready: false, error: { code, message } });

export function shouldReopenAfterHostEmptyCloudAdoption(resolution: GuestAdoptionResolution): boolean {
  return resolution.kind !== 'publication-recovery-failed'
    && resolution.kind !== 'decision-required'
    && resolution.kind !== 'waiting';
}

export function createHostGuestAdoptionDeps(options: HostGuestAdoptionDepsOptions): GuestAdoptionCoreDeps {
  const { userDataDir, assertWritable } = options;
  const dbFilePrefix = options.dbFilePrefix ?? BRAND_IDENTITY.dbFilePrefix;
  const copyFiles = options.copyOwnerFiles ?? copyGuestOwnerFiles;
  const discardFiles = options.discardOwnerFiles ?? discardGuestOwnerFileCopies;
  const forgetFiles = options.forgetOwnerFiles ?? forgetGuestOwnerFileCopies;
  const baseDeps = createProductionLocalProfileDataMigrationDeps(userDataDir, dbFilePrefix, () => isWritable(assertWritable));
  const migrationDeps: LocalProfileDataMigrationDeps = {
    ...baseDeps,
    fs: wrapMigrationFs(options.migrationFs ?? baseDeps.fs, assertWritable),
    hasExclusiveSourceAccess: () => isWritable(assertWritable),
  };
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

async function settleLegacyAdoptedTarget(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  assertWritable: () => void,
  log?: HostGuestAdoptionCoordinatorPorts['log'],
): Promise<void> {
  const claim = deps.readGuestDataOwner();
  const targetDb = deps.ownerDbPath(ownerId);
  if (
    claim.status !== 'claimed'
    || claim.ownerId !== ownerId
    || deps.isOwnerDbOpen(ownerId)
    || !deps.fileExists(targetDb)
  ) {
    assertWritable();
    return;
  }
  assertWritable();
  try {
    if (hasPendingLocalProviderKeys(targetDb, ownerId)) {
      await deps.adoptDatabase(ownerId, {});
    }
  } catch (error) {
    log?.warn?.('staged custom provider key recovery deferred for existing adopted database', {
      ownerId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await deps.forgetCopiedOwnerFiles(ownerId).catch(() => undefined);
  assertWritable();
}

export function createHostGuestAdoptionCoordinator(ports: HostGuestAdoptionCoordinatorPorts) {
  let tail: Promise<void> = Promise.resolve();
  let clientCapability: 'unknown' | 'supported' | 'legacy' = 'unknown';
  let awaitingOwnerId: string | null = null;
  let recoveryPending = false;
  let promptDelivered = false;
  const noPromptOwners = new Set<string>();
  let cancelTimer: (() => void) | null = null;
  let disposed = false;

  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const operation = tail.then(run);
    tail = operation.then(() => undefined, () => undefined);
    return operation;
  };
  const cancelFallbackTimer = () => {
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
    cancelFallbackTimer();
    void serialize(async () => {
      if (disposed || recoveryPending || awaitingOwnerId !== ownerId || !ports.isAwaitingOwner(ownerId)) return;
      ports.log?.info?.('opening clean cloud runtime without local adoption', { ownerId, reason });
      try {
        await ports.activateDeferredCloudRuntime(ownerId);
        awaitingOwnerId = null;
        if (reason === 'legacy-desktop') noPromptOwners.add(ownerId);
      } catch (error) {
        awaitingOwnerId = ports.isAwaitingOwner(ownerId) ? ownerId : null;
        ports.log?.warn?.('deferred clean cloud runtime activation failed', {
          ownerId, reason, error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };

  const scheduleFallbackTimer = (ownerId: string, reason: 'no-desktop-attached' | 'desktop-disconnected') => {
    cancelFallbackTimer();
    if (disposed || recoveryPending) return;
    if (clientCapability === 'legacy') {
      activateCleanOpenOwner(ownerId, 'legacy-desktop');
      return;
    }
    const delayMs = ports.startupFallbackDelayMs ?? DEFAULT_STARTUP_FALLBACK_DELAY_MS;
    const onFire = () => {
      cancelTimer = null;
      activateCleanOpenOwner(ownerId, reason);
    };
    if (ports.scheduleTimer) {
      cancelTimer = ports.scheduleTimer(onFire, delayMs);
      return;
    }
    const timer = setTimeout(onFire, delayMs);
    timer.unref?.();
    cancelTimer = () => clearTimeout(timer);
  };

  const reconcileFallbackTimer = (reason: 'no-desktop-attached' | 'desktop-disconnected') => {
    if (disposed || !awaitingOwnerId || recoveryPending || (reason === 'no-desktop-attached' && promptDelivered)) {
      cancelFallbackTimer();
      return;
    }
    if (clientCapability === 'legacy') {
      activateCleanOpenOwner(awaitingOwnerId, 'legacy-desktop');
      return;
    }
    if (ports.hasNativeClient?.() === true && clientCapability === 'supported') {
      cancelFallbackTimer();
      return;
    }
    scheduleFallbackTimer(awaitingOwnerId, reason);
  };

  const onClientAttachment = (supportsGuestAdoption: boolean) => {
    if (supportsGuestAdoption) {
      clientCapability = 'supported';
      if (ports.hasNativeClient === undefined || ports.hasNativeClient()) {
        cancelFallbackTimer();
      } else {
        reconcileFallbackTimer('no-desktop-attached');
      }
      return;
    }
    if (clientCapability === 'unknown' || ports.hasNativeClient?.() !== true) {
      clientCapability = 'legacy';
    }
    if (clientCapability === 'legacy' && awaitingOwnerId && !recoveryPending) {
      activateCleanOpenOwner(awaitingOwnerId, 'legacy-desktop');
    }
  };

  const onNativeClientChanged = (connected: boolean) => {
    if (connected) {
      if (clientCapability === 'supported') cancelFallbackTimer();
      return;
    }
    reconcileFallbackTimer('desktop-disconnected');
  };

  const needsRecovery = (ownerId: string): boolean => {
    const record = parseGuestAdoptionRecord(buildDeps(() => {}, () => false).readRecord(ownerId));
    return record?.status === 'adopting' || record?.nativeTransferPending === true;
  };
  const shouldDeferDefaultBot = (ownerId: string | null): boolean => {
    if (!ownerId || ownerId === LOCAL_PROFILE_DATA_OWNER_ID || noPromptOwners.has(ownerId)) return false;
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
    _options?: { readonly startup?: boolean },
  ): Promise<HostGuestAdoptionPrepareResult> =>
    serialize(async () => {
      cancelFallbackTimer();
      awaitingOwnerId = null;
      recoveryPending = false;
      promptDelivered = false;
      noPromptOwners.clear();
      const normalized = ownerId.trim();
      if (!normalized || normalized === LOCAL_PROFILE_DATA_OWNER_ID) return { kind: 'proceed' };
      assertWritable();
      const deps = buildDeps(assertWritable);
      if (deps.readGuestDataOwner().status === 'unreadable'
        && (!deps.fileExists(deps.ownerDbPath(normalized)) || deps.hasPendingDatabasePublication(normalized))) {
        return { kind: 'failed', message: 'local profile owner marker is unreadable' };
      }
      const existingRecord = parseGuestAdoptionRecord(deps.readRecord(normalized));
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
          noPromptOwners.add(normalized);
          return { kind: 'proceed' };
        }
        awaitingOwnerId = normalized;
        reconcileFallbackTimer('no-desktop-attached');
        return { kind: 'decision-required' };
      }
      if (resolution.kind === 'publication-recovery-failed') {
        return { kind: 'failed', message: `unfinished local database publication could not be recovered (${resolution.code})` };
      }
      if (resolution.kind === 'not-applicable') {
        await settleLegacyAdoptedTarget(deps, normalized, assertWritable, ports.log);
      }
      if (resolution.kind === 'adopted') ports.log?.info?.('local profile database adopted for cloud owner', { ownerId: normalized });
      assertWritable();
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
    cancelFallbackTimer();
    await ports.waitForStartup?.();
    return serialize(async () => {
      const readyOpen = ports.isOwnerRuntimeReady(normalized);
      const awaiting = ports.isAwaitingOwner(normalized);
      if (!readyOpen && !awaiting) return fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
      const assertWritable = ports.captureWritableGuard?.(normalized) ?? (() => ports.assertWritableForClient(normalized));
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
          } catch {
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
            ),
            async () => {
              const deps = buildDeps(assertWritable, () => false);
              if (parseGuestAdoptionRecord(deps.readRecord(normalized))?.nativeTransferPending !== true) return;
              await resolveGuestAdoption(deps, normalized, undefined);
              if (parseGuestAdoptionRecord(deps.readRecord(normalized))?.nativeTransferPending === true) {
                throw new Error('native subscription transfer is still pending');
              }
            });
        } catch (error) {
          if (!isWritable(assertWritable) && !ports.isAwaitingOwner(normalized)) return fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
          awaitingOwnerId = ports.isAwaitingOwner(normalized) ? normalized : null;
          recoveryPending = needsRecovery(normalized);
          ports.log?.warn?.('guest content adoption into empty cloud runtime failed', {
            ownerId: normalized,
            step: error instanceof GuestAdoptionStepError ? error.step : 'unexpected',
            code: guestAdoptionFailureCode(error),
          });
          return fail(GUEST_ADOPTION_FAILED, GUEST_ADOPTION_FAILED_MESSAGE);
        }
        if (openResolution.kind === 'publication-recovery-failed') {
          awaitingOwnerId = ports.isAwaitingOwner(normalized) ? normalized : null;
          recoveryPending = true;
          ports.log?.warn?.('unfinished target database publication could not be recovered', { ownerId: normalized, code: openResolution.code });
          return fail('DB_INIT_FAILED', 'unfinished local database publication could not be recovered');
        }
        if (openResolution.kind === 'decision-required') {
          awaitingOwnerId = ports.isAwaitingOwner(normalized) ? normalized : null;
          promptDelivered = awaitingOwnerId !== null;
          return { ready: false, guestAdoption: openResolution.offer };
        }
        if (openResolution.kind === 'waiting') {
          awaitingOwnerId = ports.isAwaitingOwner(normalized) ? normalized : null;
          return fail(GUEST_ADOPTION_DECISION_REQUIRED, GUEST_ADOPTION_WAITING_MESSAGE);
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
        awaitingOwnerId = normalized;
        recoveryPending = needsRecovery(normalized);
        ports.log?.warn?.('guest content adoption failed; waiting for retry or skip', {
          ownerId: normalized,
          step: error instanceof GuestAdoptionStepError ? error.step : 'unexpected',
          code: guestAdoptionFailureCode(error),
        });
        return fail(GUEST_ADOPTION_FAILED, GUEST_ADOPTION_FAILED_MESSAGE);
      }
      if (resolution.kind === 'decision-required') {
        awaitingOwnerId = normalized;
        promptDelivered = true;
        return { ready: false, guestAdoption: resolution.offer };
      }
      if (resolution.kind === 'waiting') return fail(GUEST_ADOPTION_DECISION_REQUIRED, GUEST_ADOPTION_WAITING_MESSAGE);
      if (resolution.kind === 'publication-recovery-failed') {
        awaitingOwnerId = normalized;
        recoveryPending = true;
        ports.log?.warn?.('unfinished target database publication could not be recovered', { ownerId: normalized, code: resolution.code });
        return fail('DB_INIT_FAILED', 'unfinished local database publication could not be recovered');
      }
      if (resolution.kind === 'adopted') ports.log?.info?.('local profile database adopted for cloud owner', { ownerId: normalized });
      if (resolution.kind === 'adopted' && needsRecovery(normalized)) {
        awaitingOwnerId = normalized;
        recoveryPending = true;
        ports.log?.warn?.('native subscription transfer still pending; waiting for retry', { ownerId: normalized });
        return fail(GUEST_ADOPTION_FAILED, GUEST_ADOPTION_FAILED_MESSAGE);
      }
      try {
        await ports.activateDeferredCloudRuntime(normalized);
      } catch (error) {
        awaitingOwnerId = ports.isAwaitingOwner(normalized) ? normalized : null;
        recoveryPending = false;
        return fail('DB_INIT_FAILED', error instanceof Error ? error.message : String(error));
      }
      awaitingOwnerId = null;
      recoveryPending = false;
      promptDelivered = false;
      ports.onDecisionSettled?.(normalized);
      return ports.isOwnerRuntimeReady(normalized) ? { ready: true } : fail('DB_INIT_FAILED', STALE_OWNER_MESSAGE);
    });
  };

  const reset = () => {
    cancelFallbackTimer();
    awaitingOwnerId = null;
    recoveryPending = false;
    promptDelivered = false;
    noPromptOwners.clear();
  };
  const dispose = () => {
    disposed = true;
    reset();
  };

  return { prepareCloudOwner, ensureReadyForClient, onClientAttachment, onNativeClientChanged, shouldDeferDefaultBot, reset, dispose };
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
  readonly shouldReopen?: (result: T) => boolean;
  readonly afterRelease?: () => Promise<void>;
  readonly reopenRuntime: () => Promise<void>;
  readonly onReopened?: () => void;
  readonly log?: {
    warn?: (message: string, fields?: Record<string, unknown>) => void;
  };
}): Promise<T> {
  const handoff = await ports.beginHandoff();
  let boundaryReleased = false;
  const releaseBoundary = () => {
    if (boundaryReleased) return;
    boundaryReleased = true;
    handoff();
  };
  ports.freezeOwnerRequests();
  const teardownErrors: Array<{ readonly step: 'beforeDispose' | 'dispose'; readonly error: unknown }> = [];
  let adoptionError: unknown;
  let hasAdoptionError = false;
  let reopened = false;
  try {
    const { result, errors } = await ports.runBoundary({
      beforeDispose: async () => {
        try {
          await ports.beforeDispose();
        } catch (error) {
          teardownErrors.push({ step: 'beforeDispose', error });
          throw error;
        }
      },
      dispose: async () => {
        try {
          await ports.disposeRuntime();
        } catch (error) {
          teardownErrors.push({ step: 'dispose', error });
          throw error;
        }
      },
      afterDispose: async () => {
        ports.restoreAuth();
        if (teardownErrors.length > 0) {
          ports.markAwaitingOnError();
          throw teardownErrors.length === 1
            ? teardownErrors[0].error
            : new AggregateError(teardownErrors.map((e) => e.error), 'empty cloud runtime teardown failed');
        }
        try {
          const adopted = await ports.runAdoption();
          if (ports.shouldReopen && !ports.shouldReopen(adopted)) {
            ports.markAwaitingOnError();
          }
          return adopted;
        } catch (error) {
          adoptionError = error;
          hasAdoptionError = true;
          ports.markAwaitingOnError();
          throw error;
        }
      },
    });
    if (teardownErrors.length > 0) {
      ports.log?.warn?.('empty cloud runtime teardown failed before guest adoption; aborting adoption', {
        ownerId: ports.ownerId,
        failedSteps: teardownErrors.map((e) => e.step),
        errorCount: teardownErrors.length,
        errors: teardownErrors.map(({ step, error }) => `${step}: ${error instanceof Error ? error.message : String(error)}`),
      });
      throw teardownErrors.length === 1
        ? teardownErrors[0].error
        : new AggregateError(teardownErrors.map((e) => e.error), 'empty cloud runtime teardown failed');
    }
    if (hasAdoptionError) throw adoptionError;
    if (errors.length > 0) {
      ports.restoreAuth();
      ports.markAwaitingOnError();
      ports.log?.warn?.('empty cloud runtime boundary reported teardown errors; aborting adoption reopen', {
        ownerId: ports.ownerId,
        failedSteps: ['boundary'],
        errorCount: errors.length,
        errors: errors.map((err) => (err instanceof Error ? err.message : String(err))),
      });
      throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'empty cloud runtime boundary failed');
    }
    if (result === undefined) {
      ports.markAwaitingOnError();
      throw new Error('local profile database adoption did not complete');
    }
    if (ports.shouldReopen && !ports.shouldReopen(result)) {
      ports.markAwaitingOnError();
      return result;
    }
    releaseBoundary();
    try {
      await ports.afterRelease?.();
    } catch (error) {
      ports.markAwaitingOnError();
      ports.log?.warn?.('post-boundary guest adoption settlement failed; staying closed for retry', {
        ownerId: ports.ownerId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    await ports.reopenRuntime();
    reopened = true;
    return result;
  } finally {
    ports.resumeOwnerRequests();
    releaseBoundary();
    if (reopened) ports.onReopened?.();
  }
}
