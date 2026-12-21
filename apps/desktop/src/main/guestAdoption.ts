import fs from 'node:fs';

import { app } from 'electron';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

import {
  GUEST_ADOPTION_FAILED,
  type GuestAdoptionDecision,
  type GuestAdoptionOffer,
  type GuestAdoptionProgress,
} from '../shared/guestAdoption.js';
import { ownerScopedPath } from './dataOwnerPath.js';
import {
  guestAdoptionDefersNativeTransfer,
  resolveGuestAdoption,
  type GuestAdoptionCoreDeps,
  type GuestAdoptionResolution,
} from './guestAdoptionCore.js';
import {
  copyGuestOwnerFiles,
  countOwnerMemoryFiles,
  discardGuestOwnerFileCopies,
  forgetGuestOwnerFileCopies,
} from './guestAdoptionFiles.js';
import {
  isGuestAdoptionTargetDbEmpty,
  readGuestAdoptionDbSummary,
} from './localDb/guestAdoptionSnapshot.js';
import {
  adoptLocalProfileDatabase,
  createProductionLocalProfileDataMigrationDeps,
  localProfileDatabasePath,
  readLocalProfileDataOwner,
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
    isOwnerDbOpen: (ownerId) => ownerDbProbe(ownerId),
    countMemoryFiles: (ownerId) => countOwnerMemoryFiles(userDataDir, ownerId),
    copyOwnerFiles: (fromOwnerId, toOwnerId, selection) =>
      copyGuestOwnerFiles(userDataDir, fromOwnerId, toOwnerId, selection),
    discardCopiedOwnerFiles: (ownerId) => discardGuestOwnerFileCopies(userDataDir, ownerId),
    forgetCopiedOwnerFiles: (ownerId) => forgetGuestOwnerFileCopies(userDataDir, ownerId),
    inspectNativeSubscriptions: (ownerId) => inspectLocalNativeProviderAuthTransfer(ownerId).length,
    transferNativeSubscriptions: (ownerId) => {
      migrateLocalNativeProviderAuthBindings(ownerId);
      return inspectLocalNativeProviderAuthTransfer(ownerId).length === 0;
    },
    keepNativeSubscriptionsWithGuest: (ownerId) => {
      claimLocalNativeProviderAuthWithoutTransfer(ownerId);
    },
    adoptDatabase: (ownerId, options) => adoptLocalProfileDatabase(ownerId, migrationDeps, options),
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
  decision: GuestAdoptionDecision | undefined,
  publishProgress: (progress: Pick<GuestAdoptionProgress, 'phase' | 'fraction' | 'resumed'>) => void,
): Promise<GuestAdoptionEnsureOutcome> {
  let resolution: GuestAdoptionResolution;
  try {
    resolution = await resolveGuestAdoption(
      createProductionGuestAdoptionDeps(migrationDeps),
      ownerId,
      decision,
      (phase, fraction, resumed) => publishProgress({ phase, fraction, resumed }),
    );
  } catch (error) {
    return {
      kind: 'blocked',
      result: {
        ready: false,
        error: { code: GUEST_ADOPTION_FAILED, message: error instanceof Error ? error.message : String(error) },
      },
    };
  }
  if (resolution.kind === 'decision-required') {
    return { kind: 'blocked', result: { ready: false, guestAdoption: resolution.offer } };
  }
  return resolution.kind === 'not-applicable' ? { kind: 'legacy' } : { kind: 'handled' };
}

export function shouldDeferLocalNativeProviderTransfer(ownerId: string): boolean {
  try {
    return guestAdoptionDefersNativeTransfer(createProductionGuestAdoptionDeps(), ownerId);
  } catch {
    return false;
  }
}
