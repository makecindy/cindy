import { subscribeWebContentsEvents } from './webContentsEventHubCore.js';
import originalFs from 'original-fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import {
  BRAND_IDENTITY,
  legacyBrandUserDataDirNames,
} from '@cindy/maker-shared/brand-identity';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';

import { createLogger } from './logger';
import { createLegacyMigrationConfirmation } from './legacyMigrationConfirmation.js';
import { onAppSessionInvalidated } from './appSessionState.js';
import { ownerScopedPath } from './dataOwnerPath.js';
import { hasDefaultCompanion, isDbFreeOfUserData } from './localDb/guestAdoptionSnapshot.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from './security/trustedAppRenderer.js';

const fsp = originalFs.promises;

export const LEGACY_MIGRATION_MARKER_FILENAME = 'mToc';

const CINDY_MEDIA_DIR_NAME = 'cindy-media';

const DIALOGUES_DIR_NAME = 'dialogues';

const DIALOGUE_SKIP_DIR_NAMES: ReadonlySet<string> = new Set(['node_modules']);

const BROWSER_RUNTIME_DIR_NAME = 'browser-runtime';
const BROWSER_PROFILES_SUBDIR = 'browser';
const LEGACY_BROWSER_PROFILE_NAME = 'XDMaker';
const CURRENT_BROWSER_PROFILE_NAME = 'Cindy';

const BROWSER_PROFILE_SKIP_DIR_NAMES: ReadonlySet<string> = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'ShaderCache',
  'GrShaderCache',
  'GraphiteDawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'Crashpad',
  'Crash Reports',
]);
const BROWSER_PROFILE_SKIP_FILE_PREFIXES: readonly string[] = ['Singleton'];

export type LegacyMigrationPhase = 'confirm' | 'running' | 'done' | 'failed' | 'kept';
export type LegacyMigrationStage = 'db' | 'media' | 'dialogues' | 'browser';
export type LegacyMigrationFailureChoice = 'retry' | 'continue';

export interface LegacyMigrationFailure {
  startsEmpty: boolean;
}

export interface LegacyMigrationFsDeps {
  pathExists(p: string): Promise<boolean>;
  listDir(dir: string): Promise<string[]>;
  listDirEntries(
    dir: string,
  ): Promise<Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }>>;
  statMtimeMs(p: string): Promise<number>;
  statSize(p: string): Promise<number>;
  copyFile(src: string, dest: string): Promise<void>;
  rename(src: string, dest: string): Promise<void>;
  removeIfExists(p: string): Promise<void>;
  mkdirp(dir: string): Promise<void>;
  readFile(p: string): Promise<string>;
  writeFile(p: string, content: string): Promise<void>;
  isDatabaseEmpty(p: string): Promise<boolean>;
  hasDefaultCompanion(p: string): Promise<boolean>;
}

export interface LegacyMigrationUiDeps {
  publish(phase: LegacyMigrationPhase, failure?: LegacyMigrationFailure): void;
  publishStage?(stage: LegacyMigrationStage): void;
  waitForConfirm(): Promise<void>;
  waitForFailureChoice(): Promise<LegacyMigrationFailureChoice>;
}

export interface LegacyUserDataMigrationDeps {
  userDataDir: string;
  legacyDirNames: readonly string[];
  legacyDbPrefixes: readonly string[];
  currentDbPrefix: string;
  fs: LegacyMigrationFsDeps;
  now(): Date;
  log: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void };
  ui: LegacyMigrationUiDeps;
}

export type LegacyUserDataMigrationResult =
  | { status: 'marker-exists' }
  | { status: 'no-legacy-dir' }
  | {
      status: 'migrated';
      sourceDb: string | null;
      mediaCopied: boolean;
      dialoguesCopied: boolean;
      browserProfileCopied: boolean;
    }
  | { status: 'new-db-in-use' }
  | { status: 'skipped-other-unfinished' }
  | { status: 'skipped-other-account' }
  | { status: 'interrupted' }
  | { status: 'failed'; error: string };

const DB_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

export const COPY_TMP_SUFFIX = '.mtoc-tmp';

interface UnfinishedMigration {
  db: 'pending' | 'committing' | 'copied';
  sourceDb: string | null;
  afterMarkerReadError?: boolean;
  keptNoticeShown?: boolean;
}

const UNFINISHED_MIGRATION_PREFIX = `${LEGACY_MIGRATION_MARKER_FILENAME}-unfinished-`;
const UNFINISHED_MIGRATION_SUFFIX = '.json';

function unfinishedMigrationFileName(userId: string): string {
  return `${UNFINISHED_MIGRATION_PREFIX}${userId}${UNFINISHED_MIGRATION_SUFFIX}`;
}

function unfinishedMigrationPath(deps: LegacyUserDataMigrationDeps, userId: string): string {
  return path.join(deps.userDataDir, unfinishedMigrationFileName(userId));
}

async function hasOtherUnfinishedMigration(
  deps: LegacyUserDataMigrationDeps,
  userId: string,
): Promise<boolean> {
  const ownFileName = unfinishedMigrationFileName(userId);
  try {
    const entries = await deps.fs.listDir(deps.userDataDir);
    return entries.some(
      (name) =>
        name !== ownFileName &&
        name.startsWith(UNFINISHED_MIGRATION_PREFIX) &&
        name.endsWith(UNFINISHED_MIGRATION_SUFFIX) &&
        name.length > UNFINISHED_MIGRATION_PREFIX.length + UNFINISHED_MIGRATION_SUFFIX.length,
    );
  } catch {
    return true;
  }
}

async function readUnfinished(
  deps: LegacyUserDataMigrationDeps,
  userId: string,
): Promise<UnfinishedMigration | null> {
  const file = unfinishedMigrationPath(deps, userId);
  if (!(await deps.fs.pathExists(file))) return null;
  const raw = await deps.fs.readFile(file);
  try {
    const record = JSON.parse(raw) as Partial<UnfinishedMigration> | null;
    const afterMarkerReadError = record?.afterMarkerReadError === true ? true : undefined;
    const keptNoticeShown = record?.keptNoticeShown === true ? true : undefined;
    if (record?.db === 'committing' || record?.db === 'copied') {
      return { db: record.db, sourceDb: record.sourceDb ?? null, afterMarkerReadError, keptNoticeShown };
    }
    if (afterMarkerReadError || keptNoticeShown) {
      return { db: 'pending', sourceDb: null, afterMarkerReadError, keptNoticeShown };
    }
  } catch {
    deps.log.warn('legacy userData migration: unfinished record is not valid JSON');
  }
  return { db: 'pending', sourceDb: null };
}

async function writeUnfinished(
  deps: LegacyUserDataMigrationDeps,
  userId: string,
  record: UnfinishedMigration,
): Promise<void> {
  await deps.fs.writeFile(
    unfinishedMigrationPath(deps, userId),
    JSON.stringify({ schemaVersion: 1, ...record }),
  );
}

async function inspectTargetDb(
  fs: LegacyMigrationFsDeps,
  targetDbPath: string,
  unfinished: UnfinishedMigration | null,
): Promise<'missing' | 'copied' | 'empty' | 'in-use'> {
  if (!(await fs.pathExists(targetDbPath))) return 'missing';
  if (unfinished?.db === 'copied') return 'copied';
  if (
    unfinished?.db === 'committing' &&
    !(await fs.pathExists(`${targetDbPath}${COPY_TMP_SUFFIX}`))
  ) {
    return 'copied';
  }
  return (await fs.isDatabaseEmpty(targetDbPath)) ? 'empty' : 'in-use';
}

async function setAsideEmptyDb(
  deps: LegacyUserDataMigrationDeps,
  targetDbPath: string,
): Promise<void> {
  const backup = `${targetDbPath}.before-legacy-migration-${deps.now().getTime()}`;
  for (const suffix of ['', ...DB_SIDECAR_SUFFIXES]) {
    if (await deps.fs.pathExists(`${targetDbPath}${suffix}`)) {
      await deps.fs.rename(`${targetDbPath}${suffix}`, `${backup}${suffix}`);
    }
  }
}

async function copyDbAtomic(
  fs: LegacyMigrationFsDeps,
  sourceDbPath: string,
  targetDbPath: string,
  beforeCommit: () => Promise<void>,
): Promise<void> {
  const dbTmp = `${targetDbPath}${COPY_TMP_SUFFIX}`;
  await fs.removeIfExists(dbTmp);
  await fs.copyFile(sourceDbPath, dbTmp);
  const sidecarRenames: Array<{ tmp: string; final: string }> = [];
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    const sidecarSrc = `${sourceDbPath}${suffix}`;
    if (!(await fs.pathExists(sidecarSrc))) continue;
    const final = `${targetDbPath}${suffix}`;
    const tmp = `${final}${COPY_TMP_SUFFIX}`;
    await fs.removeIfExists(tmp);
    await fs.copyFile(sidecarSrc, tmp);
    sidecarRenames.push({ tmp, final });
  }
  await beforeCommit();
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    await fs.removeIfExists(`${targetDbPath}${suffix}`);
  }
  for (const { tmp, final } of sidecarRenames) {
    await fs.rename(tmp, final);
  }
  await fs.rename(dbTmp, targetDbPath);
}

async function cleanupDbTmp(fs: LegacyMigrationFsDeps, targetDbPath: string): Promise<void> {
  await fs.removeIfExists(`${targetDbPath}${COPY_TMP_SUFFIX}`);
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    await fs.removeIfExists(`${targetDbPath}${suffix}${COPY_TMP_SUFFIX}`);
  }
}

async function recordDbPending(
  deps: LegacyUserDataMigrationDeps,
  userId: string,
  targetDbPath: string,
): Promise<void> {
  const record = () => writeUnfinished(deps, userId, { db: 'pending', sourceDb: null });
  try {
    await record();
  } catch {
    if ((await readUnfinished(deps, userId))?.db === 'committing') {
      await deps.fs.removeIfExists(unfinishedMigrationPath(deps, userId));
    }
    await cleanupDbTmp(deps.fs, targetDbPath);
    await record();
  }
}

async function discardFailedDbCopy(
  deps: LegacyUserDataMigrationDeps,
  userId: string,
  targetDbPath: string,
): Promise<void> {
  await recordDbPending(deps, userId, targetDbPath);
  if (!(await deps.fs.pathExists(targetDbPath))) {
    for (const suffix of DB_SIDECAR_SUFFIXES) {
      await deps.fs.removeIfExists(`${targetDbPath}${suffix}`);
    }
  }
  await cleanupDbTmp(deps.fs, targetDbPath);
}

async function mergeCopyDir(
  fs: LegacyMigrationFsDeps,
  srcDir: string,
  destDir: string,
  skip?: {
    dirNames?: ReadonlySet<string>;
    filePrefixes?: readonly string[];
    keepExisting?: boolean;
  },
): Promise<void> {
  await fs.mkdirp(destDir);
  for (const entry of await fs.listDirEntries(srcDir)) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isSymbolicLink) continue;
    if (entry.isDirectory) {
      if (skip?.dirNames?.has(entry.name)) continue;
      await mergeCopyDir(fs, src, dest, skip);
      continue;
    }
    if (skip?.filePrefixes?.some((prefix) => entry.name.startsWith(prefix))) continue;
    if (entry.name.endsWith(COPY_TMP_SUFFIX)) continue;
    if (await fs.pathExists(dest)) {
      if (skip?.keepExisting) continue;
      const srcSize = await fs.statSize(src);
      const destSize = await fs.statSize(dest);
      if (srcSize === destSize) continue;
    }
    const tmp = `${dest}${COPY_TMP_SUFFIX}`;
    await fs.removeIfExists(tmp);
    try {
      await fs.copyFile(src, tmp);
      await fs.removeIfExists(dest);
      await fs.rename(tmp, dest);
    } catch (err) {
      await fs.removeIfExists(tmp).catch(() => undefined);
      throw err;
    }
  }
}

interface PickedSourceDb {
  path: string | null;
  skippedOtherAccount: boolean;
}

async function pickSourceDb(
  deps: LegacyUserDataMigrationDeps,
  legacyDir: string,
  userId: string,
  exactOnly = false,
): Promise<PickedSourceDb> {
  for (const prefix of deps.legacyDbPrefixes) {
    const exact = path.join(legacyDir, `${prefix}-${userId}.db`);
    if (await deps.fs.pathExists(exact)) return { path: exact, skippedOtherAccount: false };
  }
  if (exactOnly) return { path: null, skippedOtherAccount: false };
  const entries = await deps.fs.listDir(legacyDir);
  const candidates: string[] = [];
  let excludedOtherAccount = false;
  for (const name of entries) {
    if (!name.endsWith('.db')) continue;
    const prefix = deps.legacyDbPrefixes
      .filter((candidate) => name.startsWith(`${candidate}-`))
      .sort((a, b) => b.length - a.length)[0];
    if (!prefix) continue;
    const ownerId = name.slice(prefix.length + 1, -'.db'.length);
    if (ownerId !== '' && ownerId !== userId) {
      let otherHasNewDb = true;
      try {
        otherHasNewDb = await deps.fs.pathExists(
          path.join(deps.userDataDir, `${deps.currentDbPrefix}-${ownerId}.db`),
        );
      } catch {
        otherHasNewDb = true;
      }
      if (otherHasNewDb) {
        excludedOtherAccount = true;
        continue;
      }
    }
    candidates.push(name);
  }
  if (candidates.length === 0) return { path: null, skippedOtherAccount: excludedOtherAccount };
  let newest: { name: string; mtimeMs: number } | null = null;
  for (const name of candidates) {
    const mtimeMs = await deps.fs.statMtimeMs(path.join(legacyDir, name));
    if (newest == null || mtimeMs > newest.mtimeMs) newest = { name, mtimeMs };
  }
  return {
    path: newest == null ? null : path.join(legacyDir, newest.name),
    skippedOtherAccount: false,
  };
}

function isExactOwnDb(
  legacyDb: string | null,
  legacyDir: string,
  userId: string,
  legacyDbPrefixes: readonly string[],
): boolean {
  return legacyDb != null && legacyDbPrefixes.some(
    (prefix) => legacyDb === path.join(legacyDir, `${prefix}-${userId}.db`),
  );
}

async function writeMarker(
  deps: LegacyUserDataMigrationDeps,
  userId: string,
  sourceDb: string | null,
  mediaCopied: boolean,
  dialoguesCopied: boolean,
  browserProfileCopied: boolean,
): Promise<void> {
  await deps.fs.writeFile(
    path.join(deps.userDataDir, LEGACY_MIGRATION_MARKER_FILENAME),
    JSON.stringify(
      {
        schemaVersion: 1,
        migratedAt: deps.now().toISOString(),
        userId,
        sourceDb,
        mediaCopied,
        dialoguesCopied,
        browserProfileCopied,
      },
      null,
      2,
    ),
  );
}

class MigrationInterruptedError extends Error {}

function interrupted(): never {
  throw new MigrationInterruptedError('legacy userData migration interrupted');
}

interface MigrationProgress {
  confirmed: boolean;
  started: boolean;
  dbSettled: boolean;
}

async function continuingStartsEmpty(
  deps: LegacyUserDataMigrationDeps,
  userId: string,
  progress: MigrationProgress,
): Promise<boolean> {
  if (progress.dbSettled) return false;
  try {
    const target = await inspectTargetDb(
      deps.fs,
      targetDbPathFor(deps, userId),
      await readUnfinished(deps, userId),
    );
    return target === 'missing' || target === 'empty';
  } catch {
    return true;
  }
}

function targetDbPathFor(deps: LegacyUserDataMigrationDeps, userId: string): string {
  return path.join(deps.userDataDir, `${deps.currentDbPrefix}-${userId}.db`);
}

async function migrateDb(
  userId: string,
  deps: LegacyUserDataMigrationDeps,
  unfinished: UnfinishedMigration | null,
  sourceDbPath: string | null,
): Promise<string | null> {
  if (sourceDbPath == null) {
    deps.log.info('legacy userData migration: no legacy db found, skipping db step');
    return null;
  }
  const targetDbPath = targetDbPathFor(deps, userId);
  const target = await inspectTargetDb(deps.fs, targetDbPath, unfinished);
  if (target === 'copied' || target === 'in-use') {
    await cleanupDbTmp(deps.fs, targetDbPath);
    deps.log.info(
      'legacy userData migration: target db already exists, skipping db copy (%s)',
      path.basename(targetDbPath),
    );
    return target === 'copied' ? (unfinished?.sourceDb ?? null) : null;
  }
  const sourceDb = path.basename(sourceDbPath);
  const reissueCompanion = target === 'empty' && (await deps.fs.hasDefaultCompanion(targetDbPath));
  await recordDbPending(deps, userId, targetDbPath);
  try {
    await copyDbAtomic(deps.fs, sourceDbPath, targetDbPath, async () => {
      await writeUnfinished(deps, userId, { db: 'committing', sourceDb });
      if (target === 'empty') await setAsideEmptyDb(deps, targetDbPath);
    });
  } catch (err) {
    await discardFailedDbCopy(deps, userId, targetDbPath).catch((cleanupError) => {
      deps.log.warn('legacy userData migration: clean up db copy failed: %s', migrationErrorCode(cleanupError));
    });
    throw err;
  }
  await writeUnfinished(deps, userId, { db: 'copied', sourceDb });
  if (reissueCompanion) {
    const offered = path.join(ownerScopedPath(deps.userDataDir, userId), 'bots', '.initial-companion');
    await deps.fs.removeIfExists(offered).catch((err) => {
      deps.log.warn('legacy userData migration: reset default companion record failed: %s', migrationErrorCode(err));
    });
  }
  deps.log.info(
    'legacy userData migration: db copied %s -> %s',
    sourceDb,
    path.basename(targetDbPath),
  );
  return sourceDb;
}

async function attemptMigration(
  userId: string,
  deps: LegacyUserDataMigrationDeps,
  progress: MigrationProgress,
): Promise<LegacyUserDataMigrationResult> {
  progress.dbSettled = false;
  const markerPath = path.join(deps.userDataDir, LEGACY_MIGRATION_MARKER_FILENAME);
  const unfinishedPath = unfinishedMigrationPath(deps, userId);
  const markerExists = await deps.fs.pathExists(markerPath);
  const unfinished = await readUnfinished(deps, userId);
  if (markerExists && unfinished?.afterMarkerReadError) {
    await deps.fs.removeIfExists(unfinishedPath);
    return { status: 'marker-exists' };
  }
  if (markerExists && !unfinished) return { status: 'marker-exists' };
  progress.started = true;
  const otherUnfinished = await hasOtherUnfinishedMigration(deps, userId);

  const parentDir = path.dirname(deps.userDataDir);
  let legacyDir: string | null = null;
  for (const name of deps.legacyDirNames) {
    const candidate = path.join(parentDir, name);
    if (await deps.fs.pathExists(candidate)) {
      legacyDir = candidate;
      break;
    }
  }
  if (legacyDir == null) {
    if (otherUnfinished && unfinished?.db !== 'copied') {
      deps.log.info(
        'legacy userData migration: another account has an unfinished migration, leaving the legacy data for its owner',
      );
      return { status: 'skipped-other-unfinished' };
    }
    try {
      await writeMarker(deps, userId, null, false, false, false);
      await deps.fs.removeIfExists(unfinishedPath);
      deps.log.info('legacy userData migration: no legacy dir, marker written silently');
    } catch (err) {
      deps.log.warn('legacy userData migration: finalize marker failed: %s', migrationErrorCode(err));
    }
    return { status: 'no-legacy-dir' };
  }

  let legacyDb: string | null = null;
  const recorded = unfinished?.db === 'pending' ? null : unfinished?.sourceDb;
  if (recorded && path.basename(recorded) === recorded) {
    const recordedPath = path.join(legacyDir, recorded);
    if (await deps.fs.pathExists(recordedPath)) legacyDb = recordedPath;
  }
  if (legacyDb == null) {
    const picked = await pickSourceDb(deps, legacyDir, userId, otherUnfinished);
    legacyDb = picked.path;
    if (legacyDb == null && unfinished?.db !== 'copied') {
      if (otherUnfinished) {
        deps.log.info(
          'legacy userData migration: another account has an unfinished migration, leaving the legacy data for its owner',
        );
        return { status: 'skipped-other-unfinished' };
      }
      if (picked.skippedOtherAccount) {
        deps.log.info(
          'legacy userData migration: legacy databases belong to accounts with a new database, leaving them for their owners',
        );
        return { status: 'skipped-other-account' };
      }
    }
  }

  if (
    unfinished &&
    (await inspectTargetDb(deps.fs, targetDbPathFor(deps, userId), unfinished)) === 'in-use' &&
    legacyDb != null
  ) {
    deps.log.warn(
      'legacy userData migration: the new db is already in use, legacy db left unmigrated and marker not written',
    );
    if (!unfinished.keptNoticeShown) {
      deps.ui.publish('kept');
      await deps.ui.waitForConfirm().catch(interrupted);
      await writeUnfinished(deps, userId, { ...unfinished, keptNoticeShown: true }).catch((err) => {
        deps.log.warn('legacy userData migration: record notice failed: %s', migrationErrorCode(err));
      });
      deps.ui.publish('done');
    }
    return { status: 'new-db-in-use' };
  }

  if (!progress.confirmed) {
    if (
      unfinished == null &&
      isExactOwnDb(legacyDb, legacyDir, userId, deps.legacyDbPrefixes)
    ) {
      let targetMissingOrEmpty = false;
      try {
        const target = await inspectTargetDb(deps.fs, targetDbPathFor(deps, userId), null);
        targetMissingOrEmpty = target === 'missing' || target === 'empty';
      } catch {
        targetMissingOrEmpty = false;
      }
      if (targetMissingOrEmpty) {
        try {
          await writeUnfinished(deps, userId, { db: 'pending', sourceDb: null });
        } catch (err) {
          deps.log.warn(
            'legacy userData migration: record pending migration failed: %s',
            migrationErrorCode(err),
          );
        }
      }
    }
    deps.ui.publish('confirm');
    await deps.ui.waitForConfirm().catch(interrupted);
    progress.confirmed = true;
  }
  deps.ui.publish('running');

  deps.ui.publishStage?.('db');
  const copiedSourceDb = await migrateDb(userId, deps, unfinished, legacyDb);
  progress.dbSettled = true;

  let mediaCopied = false;
  const legacyMediaDir = path.join(legacyDir, CINDY_MEDIA_DIR_NAME);
  if (await deps.fs.pathExists(legacyMediaDir)) {
    deps.ui.publishStage?.('media');
    await mergeCopyDir(
      deps.fs,
      legacyMediaDir,
      path.join(deps.userDataDir, CINDY_MEDIA_DIR_NAME),
    );
    mediaCopied = true;
  }

  let dialoguesCopied = false;
  const legacyDialoguesDir = path.join(legacyDir, DIALOGUES_DIR_NAME);
  if (await deps.fs.pathExists(legacyDialoguesDir)) {
    deps.ui.publishStage?.('dialogues');
    await mergeCopyDir(
      deps.fs,
      legacyDialoguesDir,
      path.join(deps.userDataDir, DIALOGUES_DIR_NAME),
      { dirNames: DIALOGUE_SKIP_DIR_NAMES, keepExisting: true },
    );
    dialoguesCopied = true;
  }

  let browserProfileCopied = false;
  const legacyProfileDir = path.join(
    legacyDir,
    BROWSER_RUNTIME_DIR_NAME,
    BROWSER_PROFILES_SUBDIR,
    LEGACY_BROWSER_PROFILE_NAME,
  );
  if (await deps.fs.pathExists(legacyProfileDir)) {
    deps.ui.publishStage?.('browser');
    await mergeCopyDir(
      deps.fs,
      legacyProfileDir,
      path.join(
        deps.userDataDir,
        BROWSER_RUNTIME_DIR_NAME,
        BROWSER_PROFILES_SUBDIR,
        CURRENT_BROWSER_PROFILE_NAME,
      ),
      {
        dirNames: BROWSER_PROFILE_SKIP_DIR_NAMES,
        filePrefixes: BROWSER_PROFILE_SKIP_FILE_PREFIXES,
        keepExisting: true,
      },
    );
    browserProfileCopied = true;
    deps.log.info('legacy userData migration: browser profile copied (XDMaker -> Cindy)');
  }

  await writeMarker(deps, userId, copiedSourceDb, mediaCopied, dialoguesCopied, browserProfileCopied);
  await deps.fs.removeIfExists(unfinishedPath);
  deps.ui.publish('done');
  return {
    status: 'migrated',
    sourceDb: copiedSourceDb,
    mediaCopied,
    dialoguesCopied,
    browserProfileCopied,
  };
}

export async function runLegacyUserDataMigration(
  userId: string,
  deps: LegacyUserDataMigrationDeps,
): Promise<LegacyUserDataMigrationResult> {
  const progress: MigrationProgress = { confirmed: false, started: false, dbSettled: false };
  for (;;) {
    try {
      return await attemptMigration(userId, deps, progress);
    } catch (err) {
      if (err instanceof MigrationInterruptedError) return { status: 'interrupted' };
      let failureMessage = err instanceof Error ? err.message : String(err);
      deps.log.warn('legacy userData migration: migrate failed: %s', migrationErrorCode(err));
      for (;;) {
        const startsEmpty = await continuingStartsEmpty(deps, userId, progress);
        deps.ui.publish('failed', { startsEmpty });
        const choice = await deps.ui.waitForFailureChoice().catch(() => null);
        if (choice === null) return { status: 'interrupted' };
        if (choice === 'retry') break;
        try {
          const unfinished = await readUnfinished(deps, userId);
          if (!unfinished || (progress.started && unfinished.afterMarkerReadError)) {
            await writeUnfinished(deps, userId, {
              db: unfinished?.db ?? (startsEmpty ? 'pending' : 'copied'),
              sourceDb: null,
              ...(progress.started ? {} : { afterMarkerReadError: true }),
            });
          }
          return { status: 'failed', error: failureMessage };
        } catch (recordErr) {
          failureMessage = recordErr instanceof Error ? recordErr.message : String(recordErr);
          deps.log.warn('legacy userData migration: record progress failed: %s', migrationErrorCode(recordErr));
          if (!startsEmpty) return { status: 'failed', error: failureMessage };
        }
      }
    }
  }
}

const log = createLogger('legacyUserDataMigration');

let currentPhase: LegacyMigrationPhase | null = null;
let currentStage: LegacyMigrationStage | null = null;
let currentFailure: LegacyMigrationFailure | null = null;
let dialogOpen = false;
let sessionEnded = false;
const confirmation = createLegacyMigrationConfirmation<Electron.WebFrameMain>();
let confirmed: Promise<LegacyMigrationFailureChoice | undefined> | null = null;
const observed = new WeakSet<Electron.WebFrameMain>();

function present(win: Electron.BrowserWindow) {
  const frame = win.webContents.mainFrame;
  confirmation.present(frame);
  if (observed.has(frame)) return;
  const forget = () => {
    confirmation.forget(frame);
    dispose();
    observed.delete(frame);
  };
  const dispose = subscribeWebContentsEvents(win.webContents,
    ['destroyed', forget, 'once'],
    ['did-navigate', forget, 'once'],
  );
  observed.add(frame);
}
let inFlight: Promise<LegacyUserDataMigrationResult> | null = null;

let migratedUserId: string | null = null;

export function didMigrateLegacyDataForUser(userId: string | null): boolean {
  return userId !== null && migratedUserId === userId;
}

function clearPhase(): void {
  currentPhase = null;
  currentStage = null;
  currentFailure = null;
}

function broadcastPhase(
  phase: LegacyMigrationPhase,
  { stage, failure }: { stage?: LegacyMigrationStage; failure?: LegacyMigrationFailure } = {},
): void {
  if (phase === 'confirm' || phase === 'failed' || phase === 'kept') confirmed = confirmation.begin();
  if (phase === 'done') confirmation.terminal();
  currentPhase = phase;
  currentStage = phase === 'running' ? (stage ?? currentStage) : null;
  currentFailure = phase === 'failed' ? (failure ?? null) : null;
  dialogOpen = phase !== 'done';
  const payload = {
    phase,
    ...(currentStage ? { stage: currentStage } : {}),
    ...(currentFailure ?? {}),
  };
  for (const win of BrowserWindow.getAllWindows()) {
    if (isTrustedAppRendererWindow(win)) {
      present(win);
      win.webContents.send('legacy-migration:state', payload);
    }
  }
}

const migrationErrorCodes = new Set([
  'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'EIO', 'EROFS', 'EEXIST', 'EMFILE',
  'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_CANTOPEN', 'SQLITE_CORRUPT', 'SQLITE_NOTADB', 'SQLITE_IOERR',
]);

function migrationErrorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && migrationErrorCodes.has(code) ? code : 'UNKNOWN';
}

function isAbsent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const realFsDeps: LegacyMigrationFsDeps = {
  pathExists: async (p) => {
    try {
      await fsp.access(p);
      return true;
    } catch (err) {
      if (isAbsent(err)) return false;
      throw err;
    }
  },
  listDir: async (dir) => {
    try {
      return await fsp.readdir(dir);
    } catch (err) {
      if (isAbsent(err)) return [];
      throw err;
    }
  },
  listDirEntries: async (dir) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
      if (isAbsent(err)) return [];
      throw err;
    });
    return await Promise.all(
      entries.map(async (entry) => {
        const reportedSymbolicLink = entry.isSymbolicLink();
        if (reportedSymbolicLink || !entry.isDirectory()) {
          return {
            name: entry.name,
            isDirectory: entry.isDirectory(),
            isSymbolicLink: reportedSymbolicLink,
          };
        }

        const entryPath = path.join(dir, entry.name);
        try {
          const isSymbolicLink = (await fsp.lstat(entryPath)).isSymbolicLink();
          return {
            name: entry.name,
            isDirectory: !isSymbolicLink,
            isSymbolicLink,
          };
        } catch (err) {
          if (!isAbsent(err)) throw err;
          return { name: entry.name, isDirectory: false, isSymbolicLink: true };
        }
      }),
    );
  },
  statMtimeMs: async (p) => (await fsp.stat(p)).mtimeMs,
  statSize: async (p) => (await fsp.stat(p)).size,
  copyFile: (src, dest) => fsp.copyFile(src, dest),
  rename: (src, dest) => fsp.rename(src, dest),
  removeIfExists: (p) => fsp.rm(p, { force: true }),
  mkdirp: async (dir) => {
    await fsp.mkdir(dir, { recursive: true });
  },
  readFile: (p) => fsp.readFile(p, 'utf8'),
  writeFile: async (p, content) => {
    const tmp = `${p}${COPY_TMP_SUFFIX}`;
    try {
      await fsp.writeFile(tmp, content, 'utf8');
      await fsp.rename(tmp, p);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  },
  isDatabaseEmpty: async (p) => {
    try {
      return isDbFreeOfUserData(p);
    } catch (err) {
      log.warn('legacy userData migration: inspect db failed: %s', migrationErrorCode(err));
      return false;
    }
  },
  hasDefaultCompanion: async (p) => {
    try {
      return hasDefaultCompanion(p);
    } catch (err) {
      log.warn('legacy userData migration: inspect default companion failed: %s', migrationErrorCode(err));
      return false;
    }
  },
};

const electronUiDeps: LegacyMigrationUiDeps = {
  publish: (phase, failure) => {
    if (!sessionEnded || phase === 'done') broadcastPhase(phase, { failure });
  },
  publishStage: (stage) => {
    if (!sessionEnded) broadcastPhase('running', { stage });
  },
  waitForConfirm: async () => {
    await waitForAnswer();
  },
  waitForFailureChoice: async () => (await waitForAnswer()) ?? 'retry',
};

function waitForAnswer(): Promise<LegacyMigrationFailureChoice | undefined> {
  return sessionEnded || !confirmed
    ? Promise.reject(new Error('Migration confirmation unavailable'))
    : confirmed;
}

export function registerLegacyMigrationIpc(): void {
  onAppSessionInvalidated(() => {
    sessionEnded = true;
    confirmation.retire();
    clearPhase();
  });
  ipcMain.handle('legacy-migration:confirm', (event, choice?: unknown) => {
    assertTrustedAppRendererEvent(event);
    const failureChoice = choice === 'retry' || choice === 'continue' ? choice : undefined;
    if ((currentPhase === 'failed') !== (failureChoice !== undefined)) return;
    if (event.senderFrame && confirmation.confirm(event.senderFrame, failureChoice) === 'dismissed') {
      clearPhase();
    }
  });
  ipcMain.handle('legacy-migration:get-state', event => {
    assertTrustedAppRendererEvent(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && currentPhase) present(win);
    return { phase: currentPhase, stage: currentStage, ...currentFailure };
  });
}

export function shouldSkipLegacyMigrationForDevSandbox(input: {
  isPackaged: boolean;
  envUserDataDir: string | undefined;
}): boolean {
  return !input.isPackaged && Boolean(input.envUserDataDir?.trim());
}

export async function runLegacyUserDataMigrationForUser(userId: string): Promise<void> {
  if (CURRENT_CINDY_REGION !== 'cn') return;
  if (
    shouldSkipLegacyMigrationForDevSandbox({
      isPackaged: app.isPackaged,
      envUserDataDir: process.env.XDT_USER_DATA_DIR,
    })
  ) {
    log.info('legacy userData migration: dev userData override active, skipped');
    return;
  }
  if (inFlight != null) {
    await inFlight;
    return;
  }
  sessionEnded = false;
  inFlight = runLegacyUserDataMigration(userId, {
    userDataDir: app.getPath('userData'),
    legacyDirNames: legacyBrandUserDataDirNames(),
    legacyDbPrefixes: BRAND_IDENTITY.legacyDbFilePrefixes,
    currentDbPrefix: BRAND_IDENTITY.dbFilePrefix,
    fs: realFsDeps,
    now: () => new Date(),
    log,
    ui: electronUiDeps,
  });
  try {
    const result = await inFlight;
    if (result.status === 'migrated') migratedUserId = userId;
    if (result.status === 'interrupted') {
      throw new Error('legacy userData migration interrupted: account session ended');
    }
  } finally {
    if (dialogOpen || (currentPhase !== null && currentPhase !== 'done')) {
      broadcastPhase('done');
      clearPhase();
    } else if (currentPhase === 'done') {
      clearPhase();
    }
    inFlight = null;
  }
}
