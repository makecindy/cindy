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
import { atomicWriteFileSync, readAtomicFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { GUEST_ADOPTION_ITEMS, type GuestAdoptionSelection } from '../../../desktop/src/shared/guestAdoption.js';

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
  const rawRecord = readAtomicFileSync(recordPath, { repair: false });
  const existingRecord = parseGuestAdoptionRecord(rawRecord);
  // Durable terminal state. A record we cannot parse is ambiguous, so it counts as finished:
  // never refill an account from the retained local snapshot on a guess.
  const adoptionSettled = existingRecord?.status === 'adopted' || (rawRecord !== null && existingRecord === null);
  const writeRecord = (status: 'adopted' | 'skipped', selection?: GuestAdoptionSelection): void => {
    try {
      assertWritable();
      fs.mkdirSync(ownerScopedPath(userDataDir, normalizedOwnerId), { recursive: true });
      atomicWriteFileSync(
        recordPath,
        JSON.stringify({ status, decidedAt: Date.now(), ...(selection ? { selection } : {}) }),
        { durable: true },
      );
    } catch {
      // Best effort: the database state itself stays authoritative for this start.
    }
  };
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
  // database this owner already published. Best effort: it never claims or copies anything new
  // and must not stop an adopted account from starting; the next start retries.
  const settleExistingTarget = async (): Promise<void> => {
    if (!claimedBySelf || !isWritable(assertWritable)) return;
    try {
      if (hasPendingLocalProviderKeys(targetDb, normalizedOwnerId)) {
        await adoptLocalProfileDatabase(normalizedOwnerId, guardedDeps);
      }
    } catch {
      // retried on the next start
    }
    await forgetFiles(userDataDir, normalizedOwnerId, assertWritable).catch(() => undefined);
  };

  let replaceEmptyTarget = false;
  if (targetExists && !pendingPublication) {
    if (!sourceExists && !sourceSidecarExists) {
      await settleExistingTarget();
      return { status: 'no-local-db' };
    }
    // A schema-only database may be replaced only while adoption has not reached a recorded
    // terminal state. That covers a fresh account and an interrupted attempt alike, and keeps
    // an account the user deliberately emptied from being refilled from the local snapshot.
    replaceEmptyTarget = sourceExists && !adoptionSettled && checkDbEmpty(targetDb);
    if (!replaceEmptyTarget) {
      await settleExistingTarget();
      // The cloud account already has its own data: make "skip" durable so deleting that
      // data later cannot make the retained local snapshot look adoptable.
      if (sourceExists && existingRecord === null && rawRecord === null) writeRecord('skipped');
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
  if (result.status === 'adopted') {
    writeRecord(
      'adopted',
      recordedSelection ?? {
        ...(Object.fromEntries(GUEST_ADOPTION_ITEMS.map((item) => [item, true])) as GuestAdoptionSelection),
        customProviders: adoptProviderKeys,
        nativeSubscriptions: false,
      },
    );
  }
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
