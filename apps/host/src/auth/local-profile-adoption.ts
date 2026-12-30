import fs from 'node:fs';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { parseGuestAdoptionRecord } from '../../../desktop/src/main/guestAdoptionCore.js';
import {
  copyGuestOwnerFiles,
  discardGuestOwnerFileCopies,
  forgetGuestOwnerFileCopies,
  type GuestAdoptionFileSelection,
} from '../../../desktop/src/main/guestAdoptionFiles.js';
import {
  isGuestAdoptionTargetDbEmpty,
  type GuestAdoptionDbSelection,
} from '../../../desktop/src/main/localDb/guestAdoptionSnapshot.js';
import {
  adoptLocalProfileDatabase,
  createProductionLocalProfileDataMigrationDeps,
  hasPendingLocalProfileDatabasePublication,
  localProfileDatabasePath,
  readLocalProfileDataOwner,
  reserveLocalProfileDataOwnerDetailed,
  type LocalProfileDataMigrationDeps,
  type LocalProfileDataMigrationFs,
  type LocalProfileDataMigrationResult,
} from '../../../desktop/src/main/localProfileDataMigration.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { hasPendingLocalProviderKeys } from '../../../desktop/src/main/secrets/localProviderKeyAdoption.js';
import { readAtomicFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';

const GUEST_ADOPTION_RECORD_FILE = 'guest-adoption.json';
const FULL_OWNER_FILE_SELECTION: GuestAdoptionFileSelection = { projects: true, memory: true, partners: true };

export type HostLocalProfileAdoptionResult =
  | LocalProfileDataMigrationResult
  | { status: 'skipped-by-record' };

export interface AdoptHostLocalProfileOptions {
  readonly userDataDir: string;
  readonly ownerId: string;
  readonly dbFilePrefix?: string;
  readonly assertWritable: () => void;
  readonly adoptProviderKeys?: boolean;
  readonly migrationFs?: LocalProfileDataMigrationFs;
  readonly isDbEmpty?: (targetDb: string) => boolean;
  readonly copyOwnerFiles?: typeof copyGuestOwnerFiles;
  readonly discardOwnerFiles?: typeof discardGuestOwnerFileCopies;
  readonly forgetOwnerFiles?: typeof forgetGuestOwnerFileCopies;
}

function wrapMigrationFs(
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

function isWritable(assertWritable: () => void): boolean {
  try {
    assertWritable();
    return true;
  } catch {
    return false;
  }
}

export async function adoptHostLocalProfileForCloudOwner(
  options: AdoptHostLocalProfileOptions,
): Promise<HostLocalProfileAdoptionResult> {
  const normalizedOwnerId = options.ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_PROFILE_DATA_OWNER_ID) {
    return { status: 'no-local-db' };
  }

  const dbFilePrefix = options.dbFilePrefix ?? BRAND_IDENTITY.dbFilePrefix;
  const { userDataDir, assertWritable } = options;
  const copyFiles = options.copyOwnerFiles ?? copyGuestOwnerFiles;
  const discardFiles = options.discardOwnerFiles ?? discardGuestOwnerFileCopies;
  const forgetFiles = options.forgetOwnerFiles ?? forgetGuestOwnerFileCopies;
  const checkDbEmpty = options.isDbEmpty ?? isGuestAdoptionTargetDbEmpty;

  assertWritable();

  const recordPath = ownerScopedPath(userDataDir, normalizedOwnerId, GUEST_ADOPTION_RECORD_FILE);
  const existingRecord = parseGuestAdoptionRecord(readAtomicFileSync(recordPath, { repair: false }));
  if (existingRecord?.status === 'declined' || existingRecord?.status === 'skipped') {
    return { status: 'skipped-by-record' };
  }

  const recordedSelection =
    existingRecord?.status === 'adopting' && existingRecord.selection ? existingRecord.selection : undefined;
  const fileSelection: GuestAdoptionFileSelection = recordedSelection
    ? {
        projects: recordedSelection.projects,
        memory: recordedSelection.memory,
        partners: recordedSelection.partners,
      }
    : FULL_OWNER_FILE_SELECTION;
  const dbSelection: GuestAdoptionDbSelection | undefined = recordedSelection
    ? {
        tasks: recordedSelection.tasks,
        projects: recordedSelection.projects,
        schedules: recordedSelection.schedules,
        partners: recordedSelection.partners,
        customProviders: recordedSelection.customProviders,
      }
    : undefined;
  const adoptProviderKeys =
    options.adoptProviderKeys !== false && (recordedSelection ? recordedSelection.customProviders : true);

  const claim = readLocalProfileDataOwner({ userDataDir, dbFilePrefix });
  if (claim.status === 'claimed' && claim.ownerId !== normalizedOwnerId) {
    return { status: 'claimed-by-other-owner' };
  }
  const claimedBySelf = claim.status === 'claimed' && claim.ownerId === normalizedOwnerId;

  const sourceDb = localProfileDatabasePath({ userDataDir, dbFilePrefix }, LOCAL_PROFILE_DATA_OWNER_ID);
  const targetDb = localProfileDatabasePath({ userDataDir, dbFilePrefix }, normalizedOwnerId);
  const pendingPublication = hasPendingLocalProfileDatabasePublication(normalizedOwnerId, {
    userDataDir,
    dbFilePrefix,
  });
  const baseDeps = createProductionLocalProfileDataMigrationDeps(
    userDataDir,
    dbFilePrefix,
    () => isWritable(assertWritable),
  );
  const guardedDeps: LocalProfileDataMigrationDeps = {
    ...baseDeps,
    fs: wrapMigrationFs(options.migrationFs ?? baseDeps.fs, assertWritable),
    hasExclusiveSourceAccess: () => isWritable(assertWritable),
  };

  const targetExists = await guardedDeps.fs.pathExists(targetDb);
  const sourceExists = await guardedDeps.fs.pathExists(sourceDb);
  const sourceSidecarExists =
    (await guardedDeps.fs.pathExists(`${sourceDb}-wal`)) ||
    (await guardedDeps.fs.pathExists(`${sourceDb}-shm`));

  if (!targetExists && !pendingPublication && !sourceExists && !sourceSidecarExists) {
    return { status: 'no-local-db' };
  }

  // An unreadable owner marker only matters once we would actually claim or copy local data;
  // an already-open cloud database must keep starting.
  if (claim.status === 'unreadable' && !(targetExists && !pendingPublication)) {
    return { status: 'failed', error: 'local profile owner marker is unreadable' };
  }

  // Finish provider-key publication that a crash or transient fs error left staged for a
  // database this owner already published; it never claims or copies anything new.
  const settleExistingTarget = async (): Promise<HostLocalProfileAdoptionResult | null> => {
    if (!claimedBySelf || !isWritable(assertWritable)) return null;
    if (hasPendingLocalProviderKeys(targetDb, normalizedOwnerId)) {
      const recovered = await adoptLocalProfileDatabase(normalizedOwnerId, guardedDeps);
      if (recovered.status === 'failed') return recovered;
    }
    await forgetFiles(userDataDir, normalizedOwnerId, assertWritable).catch(() => undefined);
    return null;
  };

  let replaceEmptyTarget = false;
  if (targetExists && !pendingPublication) {
    if (!sourceExists && !sourceSidecarExists) {
      const failed = await settleExistingTarget();
      if (failed) return failed;
      return { status: 'no-local-db' };
    }
    // Only an owner that never adopted may replace a schema-only database. A claimed marker
    // (or a completed record) means adoption already ran: an emptied account must not be
    // refilled from the retained local snapshot.
    replaceEmptyTarget =
      sourceExists &&
      claim.status === 'unclaimed' &&
      existingRecord?.status !== 'adopted' &&
      checkDbEmpty(targetDb);
    if (!replaceEmptyTarget) {
      const failed = await settleExistingTarget();
      if (failed) return failed;
      return { status: 'target-exists' };
    }
  }

  if (sourceExists && claim.status === 'unclaimed' && adoptProviderKeys) {
    assertWritable();
    const reservation = reserveLocalProfileDataOwnerDetailed(
      normalizedOwnerId,
      userDataDir,
      dbFilePrefix,
      true,
    );
    if (reservation.status === 'owned-by-other') {
      return { status: 'claimed-by-other-owner' };
    }
    if (reservation.status === 'failed') {
      return { status: 'failed', error: 'failed to reserve local profile owner' };
    }
  }

  let copiedOwnerFiles = false;
  if (
    sourceExists &&
    (fileSelection.projects || fileSelection.memory || fileSelection.partners) &&
    fs.existsSync(ownerScopedPath(userDataDir, LOCAL_PROFILE_DATA_OWNER_ID))
  ) {
    assertWritable();
    await copyFiles(
      userDataDir,
      LOCAL_PROFILE_DATA_OWNER_ID,
      normalizedOwnerId,
      fileSelection,
      assertWritable,
    );
    copiedOwnerFiles = true;
    assertWritable();
  }

  assertWritable();
  const result = await adoptLocalProfileDatabase(normalizedOwnerId, guardedDeps, {
    ...(dbSelection ? { selection: dbSelection } : {}),
    ...(replaceEmptyTarget ? { replaceEmptyTarget: (candidate) => checkDbEmpty(candidate) } : {}),
  });
  if (result.status === 'adopted' || result.status === 'target-exists') {
    if (copiedOwnerFiles && isWritable(assertWritable)) {
      await forgetFiles(userDataDir, normalizedOwnerId, assertWritable).catch(() => undefined);
    }
    return result;
  }

  if (copiedOwnerFiles && isWritable(assertWritable)) {
    await discardFiles(userDataDir, normalizedOwnerId, assertWritable).catch(() => undefined);
  }
  return result;
}
