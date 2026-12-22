import fs from 'node:fs';

import { app } from 'electron';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

import {
  GUEST_ADOPTION_DECISION_REQUIRED,
  GUEST_ADOPTION_FAILED,
  GUEST_ADOPTION_FAILED_MESSAGE,
  GUEST_ADOPTION_WAITING_MESSAGE,
  type GuestAdoptionOffer,
  type GuestAdoptionProgress,
  type GuestAdoptionRequest,
} from '../shared/guestAdoption.js';
import { ownerScopedPath } from './dataOwnerPath.js';
import {
  GuestAdoptionStepError,
  guestAdoptionDefersNativeTransfer,
  guestAdoptionFailureCode,
  resolveGuestAdoption,
  type GuestAdoptionCoreDeps,
  type GuestAdoptionResolution,
} from './guestAdoptionCore.js';
import { createLogger } from './logger.js';
import {
  copyGuestOwnerFiles,
  countOwnerMemoryFiles,
  discardGuestOwnerFileCopies,
  forgetGuestOwnerFileCopies,
} from './guestAdoptionFiles.js';
import { getCurrentDbClientUserId } from './localDb/client/current.js';
import {
  isGuestAdoptionTargetDbEmpty,
  readGuestAdoptionDbSummary,
} from './localDb/guestAdoptionSnapshot.js';
import { readModelVisibilityAdoption } from './localDb/modelVisibilityAdoption.js';
import {
  adoptLocalProfileDatabase,
  createProductionLocalProfileDataMigrationDeps,
  hasPendingLocalProfileDatabasePublication,
  localProfileDatabasePath,
  readLocalProfileDataOwner,
  recoverLocalProfileDatabasePublication,
  type LocalProfileDataMigrationDeps,
} from './localProfileDataMigration.js';
import {
  claimLocalNativeProviderAuthWithoutTransfer,
  inspectLocalNativeProviderAuthTransfer,
  migrateLocalNativeProviderAuthBindings,
} from './maker-host/nativeProviderAuthBinding.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from './profile/profileRegistryModel.js';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';

const RECORD_FILE = 'guest-adoption.json';

let ownerDbProbe: (ownerId: string) => boolean = () => false;

export function setGuestAdoptionOwnerDbProbe(probe: (ownerId: string) => boolean): void {
  ownerDbProbe = probe;
}

export function createProductionGuestAdoptionDeps(
  migrationDeps: LocalProfileDataMigrationDeps = createProductionLocalProfileDataMigrationDeps(
    app.getPath('userData'),
    BRAND_IDENTITY.dbFilePrefix,
  ),
): GuestAdoptionCoreDeps {
  const { userDataDir } = migrationDeps;
  const recordPath = (ownerId: string) => ownerScopedPath(userDataDir, ownerId, RECORD_FILE);
  return {
    guestOwnerId: LOCAL_PROFILE_DATA_OWNER_ID,
    ownerDbPath: (ownerId) => localProfileDatabasePath(migrationDeps, ownerId),
    fileExists: (file) => fs.existsSync(file),
    readRecord: (ownerId) => readAtomicFileSync(recordPath(ownerId)),
    writeRecord: (ownerId, contents) => {
      fs.mkdirSync(ownerScopedPath(userDataDir, ownerId), { recursive: true });
      atomicWriteFileSync(recordPath(ownerId), contents, { durable: true });
    },
    readGuestDataOwner: () => readLocalProfileDataOwner(migrationDeps),
    readDbSummary: readGuestAdoptionDbSummary,
    isDbEmpty: isGuestAdoptionTargetDbEmpty,
    isDatabaseAdopted: (ownerId) =>
      readModelVisibilityAdoption(localProfileDatabasePath(migrationDeps, ownerId)) === 'adopted',
    hasPendingDatabasePublication: (ownerId) =>
      hasPendingLocalProfileDatabasePublication(ownerId, migrationDeps),
    isOwnerDbOpen: (ownerId) => ownerDbProbe(ownerId) || getCurrentDbClientUserId() === ownerId,
    countMemoryFiles: (ownerId) => countOwnerMemoryFiles(userDataDir, ownerId),
    copyOwnerFiles: (fromOwnerId, toOwnerId, selection) =>
      copyGuestOwnerFiles(userDataDir, fromOwnerId, toOwnerId, selection),
    discardCopiedOwnerFiles: (ownerId) => discardGuestOwnerFileCopies(userDataDir, ownerId),
    forgetCopiedOwnerFiles: (ownerId) => forgetGuestOwnerFileCopies(userDataDir, ownerId),
    inspectNativeSubscriptions: (ownerId) => inspectLocalNativeProviderAuthTransfer(ownerId)?.length ?? null,
    transferNativeSubscriptions: (ownerId) => {
      migrateLocalNativeProviderAuthBindings(ownerId);
      return inspectLocalNativeProviderAuthTransfer(ownerId)?.length === 0;
    },
    keepNativeSubscriptionsWithGuest: (ownerId) => {
      claimLocalNativeProviderAuthWithoutTransfer(ownerId);
    },
    adoptDatabase: (ownerId, options) => adoptLocalProfileDatabase(ownerId, migrationDeps, options),
    recoverDatabasePublication: (ownerId) => recoverLocalProfileDatabasePublication(ownerId, migrationDeps),
    now: () => Date.now(),
  };
}

export type GuestAdoptionEnsureOutcome =
  | { kind: 'legacy' }
  | { kind: 'handled' }
  | {
      kind: 'blocked';
      result:
        | { ready: false; guestAdoption: GuestAdoptionOffer }
        | { ready: false; error: { code: string; message: string } };
    };

export async function resolveGuestAdoptionBeforeEnsure(
  ownerId: string,
  migrationDeps: LocalProfileDataMigrationDeps,
  request: GuestAdoptionRequest | undefined,
  publishProgress: (progress: Pick<GuestAdoptionProgress, 'phase' | 'fraction' | 'resumed'>) => void,
  core: typeof resolveGuestAdoption = resolveGuestAdoption,
): Promise<GuestAdoptionEnsureOutcome> {
  let resolution: GuestAdoptionResolution;
  try {
    resolution = await core(
      createProductionGuestAdoptionDeps(migrationDeps),
      ownerId,
      request,
      (phase, fraction, resumed) => publishProgress({ phase, fraction, resumed }),
    );
  } catch (error) {
    createLogger('guestAdoption').error('guest content adoption failed; waiting for retry or skip', {
      step: error instanceof GuestAdoptionStepError ? error.step : 'unexpected',
      code: guestAdoptionFailureCode(error),
    });
    return {
      kind: 'blocked',
      result: { ready: false, error: { code: GUEST_ADOPTION_FAILED, message: GUEST_ADOPTION_FAILED_MESSAGE } },
    };
  }
  if (resolution.kind === 'decision-required') {
    return { kind: 'blocked', result: { ready: false, guestAdoption: resolution.offer } };
  }
  if (resolution.kind === 'waiting') {
    return {
      kind: 'blocked',
      result: {
        ready: false,
        error: { code: GUEST_ADOPTION_DECISION_REQUIRED, message: GUEST_ADOPTION_WAITING_MESSAGE },
      },
    };
  }
  if (resolution.kind === 'publication-recovery-failed') {
    createLogger('guestAdoption').error('unfinished target database publication could not be recovered', {
      step: 'database',
      code: resolution.code,
    });
    return {
      kind: 'blocked',
      result: {
        ready: false,
        error: {
          code: 'DB_INIT_FAILED',
          message: 'unfinished local database publication could not be recovered',
        },
      },
    };
  }
  if (resolution.kind === 'skipped') {
    if (resolution.inspectErrorCode) {
      createLogger('guestAdoption').warn('guest content inspection failed; skipping guest adoption', {
        step: 'inspect',
        code: resolution.inspectErrorCode,
      });
    }
    return { kind: 'handled' };
  }
  if (resolution.kind === 'adopted' && resolution.databaseCheckErrorCode) {
    createLogger('guestAdoption').warn('guest adoption post-check skipped after user opt-out', {
      step: 'database',
      code: resolution.databaseCheckErrorCode,
    });
  }
  return resolution.kind === 'not-applicable' ? { kind: 'legacy' } : { kind: 'handled' };
}

export function shouldDeferLocalNativeProviderTransfer(ownerId: string): boolean {
  const normalized = ownerId.trim();
  if (!normalized || normalized !== ownerId || normalized === LOCAL_PROFILE_DATA_OWNER_ID) return false;
  try {
    return guestAdoptionDefersNativeTransfer(createProductionGuestAdoptionDeps(), ownerId);
  } catch (error) {
    createLogger('guestAdoption').warn('guest adoption native transfer check failed; deferring transfer', {
      step: 'inspect',
      code: guestAdoptionFailureCode(error),
    });
    return true;
  }
}
