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

export type LegacyMigrationPhase = 'confirm' | 'running' | 'done' | 'failed';
export type LegacyMigrationStage = 'db' | 'media' | 'dialogues' | 'browser';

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
  writeFile(p: string, content: string): Promise<void>;
}

export interface LegacyMigrationUiDeps {
  publish(phase: LegacyMigrationPhase): void;
  publishStage?(stage: LegacyMigrationStage): void;
  waitForConfirm(): Promise<void>;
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
  | { status: 'failed'; error: string };

const DB_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

export const COPY_TMP_SUFFIX = '.mtoc-tmp';

async function copyDbAtomic(
  fs: LegacyMigrationFsDeps,
  sourceDbPath: string,
  targetDbPath: string,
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

async function mergeCopyDir(
  fs: LegacyMigrationFsDeps,
  srcDir: string,
  destDir: string,
  skip?: {
    dirNames?: ReadonlySet<string>;
    filePrefixes?: readonly string[];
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
      const srcSize = await fs.statSize(src);
      const destSize = await fs.statSize(dest);
      if (srcSize === destSize) continue;
    }
    const tmp = `${dest}${COPY_TMP_SUFFIX}`;
    await fs.removeIfExists(tmp);
    await fs.copyFile(src, tmp);
    await fs.removeIfExists(dest);
    await fs.rename(tmp, dest);
  }
}

async function pickSourceDb(
  legacyDir: string,
  userId: string,
  legacyDbPrefixes: readonly string[],
  fs: LegacyMigrationFsDeps,
): Promise<string | null> {
  for (const prefix of legacyDbPrefixes) {
    const exact = path.join(legacyDir, `${prefix}-${userId}.db`);
    if (await fs.pathExists(exact)) return exact;
  }
  const entries = await fs.listDir(legacyDir);
  const candidates = entries.filter(
    (name) =>
      name.endsWith('.db') &&
      legacyDbPrefixes.some((prefix) => name.startsWith(`${prefix}-`)),
  );
  if (candidates.length === 0) return null;
  let newest: { name: string; mtimeMs: number } | null = null;
  for (const name of candidates) {
    const mtimeMs = await fs.statMtimeMs(path.join(legacyDir, name));
    if (newest == null || mtimeMs > newest.mtimeMs) newest = { name, mtimeMs };
  }
  return newest == null ? null : path.join(legacyDir, newest.name);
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

export async function runLegacyUserDataMigration(
  userId: string,
  deps: LegacyUserDataMigrationDeps,
): Promise<LegacyUserDataMigrationResult> {
  try {
    const markerPath = path.join(deps.userDataDir, LEGACY_MIGRATION_MARKER_FILENAME);
    if (await deps.fs.pathExists(markerPath)) return { status: 'marker-exists' };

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
      await writeMarker(deps, userId, null, false, false, false);
      deps.log.info('legacy userData migration: no legacy dir, marker written silently');
      return { status: 'no-legacy-dir' };
    }

    deps.ui.publish('confirm');
    await deps.ui.waitForConfirm();
    deps.ui.publish('running');

    try {
      deps.ui.publishStage?.('db');
      let copiedSourceDb: string | null = null;
      const sourceDbPath = await pickSourceDb(legacyDir, userId, deps.legacyDbPrefixes, deps.fs);
      if (sourceDbPath == null) {
        deps.log.info('legacy userData migration: no legacy db found, skipping db step');
      } else {
        const targetDbPath = path.join(
          deps.userDataDir,
          `${deps.currentDbPrefix}-${userId}.db`,
        );
        if (await deps.fs.pathExists(targetDbPath)) {
          await cleanupDbTmp(deps.fs, targetDbPath);
          deps.log.info(
            'legacy userData migration: target db already exists, skipping db copy (%s)',
            path.basename(targetDbPath),
          );
        } else {
          await copyDbAtomic(deps.fs, sourceDbPath, targetDbPath);
          copiedSourceDb = path.basename(sourceDbPath);
          deps.log.info(
            'legacy userData migration: db copied %s -> %s',
            copiedSourceDb,
            path.basename(targetDbPath),
          );
        }
      }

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
          { dirNames: DIALOGUE_SKIP_DIR_NAMES },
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
          },
        );
        browserProfileCopied = true;
        deps.log.info('legacy userData migration: browser profile copied (XDMaker -> Cindy)');
      }

      await writeMarker(deps, userId, copiedSourceDb, mediaCopied, dialoguesCopied, browserProfileCopied);
      deps.ui.publish('done');
      return {
        status: 'migrated',
        sourceDb: copiedSourceDb,
        mediaCopied,
        dialoguesCopied,
        browserProfileCopied,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.log.warn('legacy userData migration failed (will retry next login): %s', message);
      deps.ui.publish('failed');
      return { status: 'failed', error: message };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.warn('legacy userData migration aborted: %s', message);
    return { status: 'failed', error: message };
  }
}

const log = createLogger('legacyUserDataMigration');

let currentPhase: LegacyMigrationPhase | null = null;
let currentStage: LegacyMigrationStage | null = null;
const confirmation = createLegacyMigrationConfirmation<Electron.WebFrameMain>();
let confirmed: Promise<void> | null = null;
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

function broadcastPhase(phase: LegacyMigrationPhase, stage?: LegacyMigrationStage): void {
  if (phase === 'confirm') confirmed = confirmation.begin();
  if (phase === 'done' || phase === 'failed') confirmation.terminal();
  currentPhase = phase;
  currentStage = phase === 'running' ? (stage ?? currentStage) : null;
  const payload = currentStage ? { phase, stage: currentStage } : { phase };
  for (const win of BrowserWindow.getAllWindows()) {
    if (isTrustedAppRendererWindow(win)) {
      present(win);
      win.webContents.send('legacy-migration:state', payload);
    }
  }
}

const realFsDeps: LegacyMigrationFsDeps = {
  pathExists: async (p) => {
    try {
      await fsp.access(p);
      return true;
    } catch {
      return false;
    }
  },
  listDir: async (dir) => {
    try {
      return await fsp.readdir(dir);
    } catch {
      return [];
    }
  },
  listDirEntries: async (dir) => {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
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
            log.warn(
              'legacy userData migration: failed to lstat directory entry, skipping %s: %s',
              entryPath,
              err instanceof Error ? err.message : String(err),
            );
            return { name: entry.name, isDirectory: false, isSymbolicLink: true };
          }
        }),
      );
    } catch {
      return [];
    }
  },
  statMtimeMs: async (p) => (await fsp.stat(p)).mtimeMs,
  statSize: async (p) => (await fsp.stat(p)).size,
  copyFile: (src, dest) => fsp.copyFile(src, dest),
  rename: (src, dest) => fsp.rename(src, dest),
  removeIfExists: (p) => fsp.rm(p, { force: true }),
  mkdirp: async (dir) => {
    await fsp.mkdir(dir, { recursive: true });
  },
  writeFile: (p, content) => fsp.writeFile(p, content, 'utf8'),
};

const electronUiDeps: LegacyMigrationUiDeps = {
  publish: (phase) => broadcastPhase(phase),
  publishStage: (stage) => broadcastPhase('running', stage),
  waitForConfirm: () => confirmed ?? Promise.reject(new Error('Migration confirmation unavailable')),
};

export function registerLegacyMigrationIpc(): void {
  onAppSessionInvalidated(() => {
    confirmation.retire();
    currentPhase = null;
    currentStage = null;
  });
  ipcMain.handle('legacy-migration:confirm', event => {
    assertTrustedAppRendererEvent(event);
    if (event.senderFrame && confirmation.confirm(event.senderFrame) === 'dismissed') {
      currentPhase = null;
      currentStage = null;
    }
  });
  ipcMain.handle('legacy-migration:get-state', event => {
    assertTrustedAppRendererEvent(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && currentPhase) present(win);
    return { phase: currentPhase, stage: currentStage };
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
  } finally {
    inFlight = null;
  }
}
