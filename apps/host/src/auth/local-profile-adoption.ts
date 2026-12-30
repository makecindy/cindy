import fs from 'node:fs';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { parseGuestAdoptionRecord } from '../../../desktop/src/main/guestAdoptionCore.js';
import {
  copyGuestOwnerFiles,
  discardGuestOwnerFileCopies,
  forgetGuestOwnerFileCopies,
} from '../../../desktop/src/main/guestAdoptionFiles.js';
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
import { readAtomicFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';

const GUEST_ADOPTION_RECORD_FILE = 'guest-adoption.json';
const FULL_OWNER_FILE_SELECTION = { projects: true, memory: true, partners: true } as const;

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

  assertWritable();

  const recordPath = ownerScopedPath(userDataDir, normalizedOwnerId, GUEST_ADOPTION_RECORD_FILE);
  const existingRecord = parseGuestAdoptionRecord(readAtomicFileSync(recordPath, { repair: false }));
  if (existingRecord?.status === 'declined' || existingRecord?.status === 'skipped') {
    return { status: 'skipped-by-record' };
  }

  const claim = readLocalProfileDataOwner({ userDataDir, dbFilePrefix });
  if (claim.status === 'claimed' && claim.ownerId !== normalizedOwnerId) {
    return { status: 'claimed-by-other-owner' };
  }
  if (claim.status === 'unreadable') {
    return { status: 'failed', error: 'local profile owner marker is unreadable' };
  }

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

  if (targetExists && !pendingPublication) {
    assertWritable();
    const result = await adoptLocalProfileDatabase(normalizedOwnerId, guardedDeps);
    if (
      result.status === 'target-exists' &&
      claim.status === 'claimed' &&
      claim.ownerId === normalizedOwnerId &&
      isWritable(assertWritable)
    ) {
      await forgetFiles(userDataDir, normalizedOwnerId, assertWritable).catch(() => undefined);
    }
    return result;
  }

  if (sourceExists && claim.status === 'unclaimed' && options.adoptProviderKeys !== false) {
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
  if (sourceExists && fs.existsSync(ownerScopedPath(userDataDir, LOCAL_PROFILE_DATA_OWNER_ID))) {
    assertWritable();
    await copyFiles(
      userDataDir,
      LOCAL_PROFILE_DATA_OWNER_ID,
      normalizedOwnerId,
      FULL_OWNER_FILE_SELECTION,
      assertWritable,
    );
    copiedOwnerFiles = true;
    assertWritable();
  }

  assertWritable();
  const result = await adoptLocalProfileDatabase(normalizedOwnerId, guardedDeps);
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
