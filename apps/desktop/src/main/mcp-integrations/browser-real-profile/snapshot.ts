import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

import {
  MANAGED_CDP_PORT,
  MANAGED_PROFILE,
  REAL_MANAGED_PROFILE,
} from '../browser-managed-config.js';
import {
  OPTIONAL_BROWSER_PROFILE_DATABASES,
  REAL_PROFILE_READ_DENIED,
  type BrowserProfileCopyWarning,
} from '../../../shared/browserBackend.js';
import { resolveSourceBrowserFromOs } from './source.js';
import {
  isRealProfileError,
  RealProfileError,
  type InstalledChromium,
  type SnapshotResult,
} from './types.js';

const COMPLETE_MARKER = '.cindy-real-profile-complete';

/** SQLite auth databases that must be copied consistently (online-backup). */
const AUTH_DB_RELATIVE_PATHS = [
  'Cookies',
  path.join('Network', 'Cookies'),
  ...OPTIONAL_BROWSER_PROFILE_DATABASES,
] as const;

const PLAIN_PROFILE_FILES = ['Preferences'] as const;

const SNAPSHOT_PROFILE_RELATIVE_PATHS = [
  ...AUTH_DB_RELATIVE_PATHS,
  ...PLAIN_PROFILE_FILES,
] as const;

const COOKIE_DB_CANDIDATES = ['Cookies', path.join('Network', 'Cookies')] as const;

/** Profile wrapper under the runtime (`browser/Cindy-real`). Cleanup deletes this whole tree. */
export function realProfileProfileDir(runtimeDir: string): string {
  return path.join(runtimeDir, 'browser', REAL_MANAGED_PROFILE);
}

/**
 * Chrome `--user-data-dir` for the consented snapshot. The vendored runtime
 * launches `CONFIG_DIR/browser/<profile>/user-data`, so cookies must land here
 * — not in the profile wrapper itself.
 */
export function realProfileDestDir(runtimeDir: string): string {
  return path.join(realProfileProfileDir(runtimeDir), 'user-data');
}

export function isolatedProfileDestDir(runtimeDir: string): string {
  return path.join(runtimeDir, 'browser', 'Cindy');
}

export function lastUsedProfileName(localStateRaw: string): string {
  try {
    const parsed = JSON.parse(localStateRaw) as { profile?: { last_used?: unknown } };
    const lastUsed = parsed.profile?.last_used;
    if (typeof lastUsed === 'string' && lastUsed.trim()) return lastUsed.trim();
  } catch {
    // Fall through to Default when Local State is missing or malformed.
  }
  return 'Default';
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * Only the encryption metadata is needed to reuse website cookies. Never
 * clone Chrome's device/sign-in identity or profile account cache: this copy
 * has no matching browser OAuth identity and must not reconcile Google cookies.
 * Select dest Default explicitly so Chrome cannot reopen an empty sibling.
 */
export function rewriteLocalStateForManagedDefault(
  localStateRaw: string,
): string {
  const source = parseJsonObject(localStateRaw);
  const parsed = {
    ...(source?.os_crypt ? { os_crypt: source.os_crypt } : {}),
    profile: {
      last_used: 'Default',
      last_active_profiles: ['Default'],
      profiles_order: ['Default'],
      profiles_created: 1,
      show_picker_on_startup: false,
      info_cache: {
        Default: {
          name: MANAGED_PROFILE,
          shortcut_name: MANAGED_PROFILE,
          user_name: MANAGED_PROFILE,
        },
      },
    },
  };
  return `${JSON.stringify(parsed)}\n`;
}

/** Chrome user-profile folders that are not dest `Default` leftover from a previous launch. */
const EXTRA_CHROME_PROFILE_DIR = /^(Profile \d+|Guest Profile)$/;

export function pruneExtraChromeProfiles(userDataDir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(userDataDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!EXTRA_CHROME_PROFILE_DIR.test(entry.name)) continue;
    fs.rmSync(path.join(userDataDir, entry.name), { recursive: true, force: true });
  }
}

/** HTTP / GPU caches that cannot replay a login. Dest Default is otherwise rebuilt. */
const DISCARDABLE_PROFILE_CACHE_NAMES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'GrShaderCache',
  'ShaderCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
]);

/**
 * State of extensions installed inside the agent browser. Never copied from
 * the source profile, so it carries no source credentials; dropping it on every
 * launch would uninstall the user's agent-browser extensions.
 *
 * Chrome names every profile-level extension store with "Extension"
 * (`Extensions`, `Local Extension Settings`, `Extension State`,
 * `DNR Extension Rules`, `Extension Cookies` and its SQLite `-wal` / `-journal`
 * sidecars, ...), so match the word rather than enumerate a list that misses
 * new stores. `Secure Preferences` holds the extension registry and its MACs.
 */
function isAgentExtensionState(name: string): boolean {
  return name === 'Secure Preferences' || /Extension/.test(name);
}

/** Per-origin IndexedDB folder owned by an extension (e.g. 1Password's vault). */
const EXTENSION_INDEXED_DB_ENTRY = /^chrome-extension_/;

/** Throws on enumeration failure so leftover site data blocks the snapshot, like `rmSync` does. */
function pruneSiteIndexedDb(indexedDbDir: string): void {
  for (const entry of fs.readdirSync(indexedDbDir, { withFileTypes: true })) {
    if (EXTENSION_INDEXED_DB_ENTRY.test(entry.name)) continue;
    fs.rmSync(path.join(indexedDbDir, entry.name), { recursive: true, force: true });
  }
}

/**
 * Drop leftover Local Storage / site IndexedDB / Service Worker / etc. from a
 * previous source profile. Keep this snapshot's auth files, caches, and the
 * agent browser's own extension state.
 */
export function pruneNonAuthProfileState(destProfileDir: string): void {
  const keep = new Set<string>(DISCARDABLE_PROFILE_CACHE_NAMES);
  for (const relative of SNAPSHOT_PROFILE_RELATIVE_PATHS) {
    keep.add(relative.split(/[/\\]/)[0] ?? relative);
  }
  for (const entry of fs.readdirSync(destProfileDir, { withFileTypes: true })) {
    if (keep.has(entry.name) || isAgentExtensionState(entry.name)) continue;
    if (entry.name === 'IndexedDB' && entry.isDirectory()) {
      pruneSiteIndexedDb(path.join(destProfileDir, entry.name));
      continue;
    }
    fs.rmSync(path.join(destProfileDir, entry.name), { recursive: true, force: true });
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    return asObject(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/**
 * Source `Preferences` refreshed onto dest, except the `extensions` subtree,
 * which belongs to the agent browser (install signature, commands, pins).
 * Missing/malformed sources may fall back to the old dest, but every path
 * removes browser identity before Chrome starts. Otherwise DICE can issue a
 * Google logout when copied cookies have no matching browser refresh tokens.
 */
export function mergeManagedPreferences(
  sourceRaw: string | null,
  destRaw: string | null,
): string {
  const dest = parseJsonObject(destRaw);
  const source = parseJsonObject(sourceRaw);
  const merged = { ...(source ?? dest ?? {}) };
  const destExtensions = dest?.extensions;
  if (destExtensions === undefined) {
    delete merged.extensions;
  } else {
    merged.extensions = destExtensions;
  }
  for (const key of [
    'account_info',
    'account_values',
    'account_tracker_service_last_update',
    'google',
    'gaia_cookie',
    'sync',
  ]) {
    delete merged[key];
  }
  // Chromium recomputes allowed at startup from allowed_on_next_startup.
  // Do not let copied primary-account/device fields survive in this subtree.
  merged.signin = { allowed: false, allowed_on_next_startup: false };
  return JSON.stringify(merged);
}

function readFileIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function profileIsLocked(options: {
  profileDir: string;
  platform: NodeJS.Platform;
}): boolean {
  if (options.platform !== 'win32') return false;
  for (const relative of COOKIE_DB_CANDIDATES) {
    const cookieDb = path.join(options.profileDir, relative);
    if (!fs.existsSync(cookieDb)) continue;
    try {
      const fd = fs.openSync(cookieDb, 'r+');
      fs.closeSync(fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') return true;
    }
  }
  return false;
}

/**
 * Chrome 127+ on Windows may encrypt cookies with an app-bound `v20` key.
 * Those values cannot be decrypted from Cindy's separate user-data-dir.
 */
export function profileUsesAppBoundEncryption(profileDir: string): boolean {
  for (const relative of COOKIE_DB_CANDIDATES) {
    const cookieDb = path.join(profileDir, relative);
    if (!fs.existsSync(cookieDb)) continue;
    const db = new DatabaseSync(cookieDb, { readOnly: true, timeout: 5000 });
    try {
      const columns = db.prepare('PRAGMA table_info(cookies)').all() as Array<{
        name?: unknown;
      }>;
      if (!columns.some((column) => column.name === 'encrypted_value')) continue;
      const row = db
        .prepare(
          "SELECT 1 AS detected FROM cookies WHERE substr(encrypted_value, 1, 3) = x'763230' LIMIT 1",
        )
        .get();
      if (row !== undefined) return true;
    } finally {
      db.close();
    }
  }
  return false;
}

function isPermissionDenied(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

function isDatabaseLocked(err: unknown): boolean {
  const error = err as { code?: string; errcode?: number } | null;
  // node:sqlite reports ERR_SQLITE_ERROR plus SQLite's numeric (possibly extended) code.
  const primary = typeof error?.errcode === 'number' ? error.errcode & 0xff : undefined;
  return (
    primary === 5 ||
    primary === 6 ||
    error?.code === 'SQLITE_BUSY' ||
    error?.code === 'SQLITE_LOCKED' ||
    error?.code === 'EBUSY'
  );
}

function copyWarningReason(err: unknown): BrowserProfileCopyWarning['reason'] {
  if (isDatabaseLocked(err)) return 'locked';
  if (isPermissionDenied(err)) return 'permission-denied';
  return 'copy-failed';
}

function tryOpenRead(filePath: string): 'ok' | 'missing' | 'denied' {
  try {
    const fd = fs.openSync(filePath, 'r');
    fs.closeSync(fd);
    return 'ok';
  } catch (err) {
    if (isPermissionDenied(err)) return 'denied';
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return 'ok';
  }
}

function tryOpenDir(dirPath: string): 'ok' | 'missing' | 'denied' {
  try {
    const dir = fs.opendirSync(dirPath);
    dir.closeSync();
    return 'ok';
  } catch (err) {
    if (isPermissionDenied(err)) return 'denied';
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return 'ok';
  }
}

/**
 * Open-only probe of the source Chromium profile. Does not copy cookies.
 * `readable: true` means Full Disk Access is already granted or not the blocker
 * (missing Chrome / missing files). Tests must pass a fake `source`.
 */
export function probeSourceProfileReadAccess(source: InstalledChromium): { readable: boolean } {
  const userData = tryOpenDir(source.userDataDir);
  if (userData === 'denied') return { readable: false };
  if (userData === 'missing') return { readable: true };

  const localStatePath = path.join(source.userDataDir, 'Local State');
  const localState = tryOpenRead(localStatePath);
  if (localState === 'denied') return { readable: false };

  let sourceProfile = 'Default';
  if (localState === 'ok') {
    try {
      sourceProfile = lastUsedProfileName(fs.readFileSync(localStatePath, 'utf8'));
    } catch (err) {
      if (isPermissionDenied(err)) return { readable: false };
    }
  }

  const sourceProfileDir = path.join(source.userDataDir, sourceProfile);
  const profileDir = tryOpenDir(sourceProfileDir);
  if (profileDir === 'denied') return { readable: false };

  // Optional password/autofill access must not prevent cookie reuse.
  for (const relative of COOKIE_DB_CANDIDATES) {
    const result = tryOpenRead(path.join(sourceProfileDir, relative));
    if (result === 'denied') return { readable: false };
  }
  return { readable: true };
}

/** Production entry: resolve the OS source browser, then probe. Never returns paths. */
export function probeOsSourceProfileReadAccess(options?: {
  resolveSource?: () => InstalledChromium;
}): { readable: boolean } {
  try {
    const source = (options?.resolveSource ?? resolveSourceBrowserFromOs)();
    return probeSourceProfileReadAccess(source);
  } catch (err) {
    if (isRealProfileError(err) && err.code === 'NO_CHROMIUM') return { readable: true };
    if (isPermissionDenied(err)) return { readable: false };
    return { readable: true };
  }
}

function throwReadDenied(): never {
  throw new RealProfileError(REAL_PROFILE_READ_DENIED, REAL_PROFILE_READ_DENIED);
}

function secureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows cannot always chmod; the snapshot still lives under userData.
  }
}

const SQLITE_SIDECARS = ['-wal', '-shm', '-journal'] as const;

function removeSqliteAndSidecars(filePath: string): void {
  fs.rmSync(filePath, { force: true });
  for (const suffix of SQLITE_SIDECARS) {
    fs.rmSync(filePath + suffix, { force: true });
  }
}

function publishStagedFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  removeSqliteAndSidecars(dest);
  fs.renameSync(src, dest);
  for (const suffix of SQLITE_SIDECARS) {
    const side = src + suffix;
    if (fs.existsSync(side)) {
      fs.renameSync(side, dest + suffix);
    }
  }
}

/**
 * Swap this snapshot's auth files onto dest only after the staging tree is
 * complete. Dest HTTP/GPU caches stay; leftover Cookies vs Network/Cookies,
 * Login Data, and site credential stores from a previous source do not.
 */
function publishStagedSnapshot(options: {
  stagingDir: string;
  destDir: string;
  copiedRelative: ReadonlySet<string>;
}): void {
  const { stagingDir, destDir, copiedRelative } = options;
  secureDir(path.dirname(destDir));
  secureDir(destDir);
  const destProfileDir = path.join(destDir, 'Default');
  secureDir(destProfileDir);
  secureDir(path.join(destProfileDir, 'Network'));

  publishStagedFile(path.join(stagingDir, 'Local State'), path.join(destDir, 'Local State'));

  for (const relative of SNAPSHOT_PROFILE_RELATIVE_PATHS) {
    const destFile = path.join(destProfileDir, relative);
    const stagingFile = path.join(stagingDir, 'Default', relative);
    if (copiedRelative.has(relative)) {
      publishStagedFile(stagingFile, destFile);
    } else {
      removeSqliteAndSidecars(destFile);
    }
  }

  pruneNonAuthProfileState(destProfileDir);
  pruneExtraChromeProfiles(destDir);
}

async function copySqliteDatabase(src: string, dest: string, optional: boolean): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  removeSqliteAndSidecars(dest);
  if (typeof backup !== 'function') {
    throw new Error('sqlite backup API unavailable');
  }
  // Keep OS permission errors distinguishable from SQLite's generic CANTOPEN.
  const fd = fs.openSync(src, 'r');
  fs.closeSync(fd);
  const source = new DatabaseSync(src, { readOnly: true, timeout: optional ? 0 : 5000 });
  try {
    // Acquire a read snapshot before async backup: an exclusive Chrome password
    // lock should fail promptly, not leave backup retrying SQLITE_BUSY indefinitely.
    // Holding this read transaction also prevents a lock race before backup starts.
    source.exec('BEGIN');
    source.prepare('PRAGMA schema_version').get();
    // Node 24 / Electron 41: backup is module-level `backup(sourceDb, dest)`.
    // DatabaseSync#backup does not exist; copyFile + WAL sidecars is not a
    // consistent snapshot while the source Chrome is open.
    await backup(source, dest);
  } finally {
    source.close();
  }
}

/**
 * Web Data also stores Chrome OAuth refresh tokens, not just autofill. Remove
 * them offline in staging: letting Chrome revoke a copied token on startup
 * would revoke the everyday browser's token on Google's server as well.
 */
function removeCopiedBrowserTokens(webDataPath: string): void {
  const db = new DatabaseSync(webDataPath);
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_service'").get()) {
      db.exec('DELETE FROM token_service');
    }
  } finally {
    db.close();
  }
}

export async function snapshotRealProfile(options: {
  source: InstalledChromium;
  destDir: string;
  platform?: NodeJS.Platform;
  assertBeforePublish?: () => void;
}): Promise<SnapshotResult> {
  const platform = options.platform ?? process.platform;
  const destDir = options.destDir;
  if (
    path.basename(destDir) !== 'user-data' ||
    path.basename(path.dirname(destDir)) !== REAL_MANAGED_PROFILE
  ) {
    throw new RealProfileError(
      'COPY_FAILED',
      `Refusing to snapshot into ${path.basename(path.dirname(destDir))}/${path.basename(destDir)}; expected ${REAL_MANAGED_PROFILE}/user-data.`,
    );
  }

  const localStatePath = path.join(options.source.userDataDir, 'Local State');
  let localStateRaw = '{}';
  try {
    if (fs.existsSync(localStatePath)) {
      localStateRaw = fs.readFileSync(localStatePath, 'utf8');
    }
  } catch (err) {
    if (isPermissionDenied(err)) throwReadDenied();
    throw err;
  }
  const sourceProfile = lastUsedProfileName(localStateRaw);
  const sourceProfileDir = path.join(options.source.userDataDir, sourceProfile);

  if (!fs.existsSync(sourceProfileDir)) {
    throw new RealProfileError(
      'NO_AUTH_DB',
      `Chrome profile folder "${sourceProfile}" was not found.`,
    );
  }

  if (profileIsLocked({ profileDir: sourceProfileDir, platform })) {
    throw new RealProfileError(
      'PROFILE_LOCKED',
      'Chrome is locking its cookie database. Quit Chrome completely (including the tray icon) and try again.',
    );
  }

  if (platform === 'win32') {
    try {
      if (profileUsesAppBoundEncryption(sourceProfileDir)) {
        throw new RealProfileError(
          'APP_BOUND_ENCRYPTION_UNSUPPORTED',
          'Windows App-Bound Encryption prevents copied browser logins from being decrypted.',
        );
      }
    } catch (err) {
      if (isRealProfileError(err)) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (isDatabaseLocked(err) || code === 'EPERM' || code === 'EACCES') {
        throw new RealProfileError(
          'PROFILE_LOCKED',
          'Chrome is locking its cookie database. Quit Chrome completely and try again.',
        );
      }
      throw new RealProfileError(
        'COPY_FAILED',
        'Failed to inspect the browser cookie database before copying logins.',
      );
    }
  }

  secureDir(path.dirname(destDir));
  let stagingDir = '';

  try {
    stagingDir = fs.mkdtempSync(`${destDir}.staging-`);
    secureDir(stagingDir);
    const stagingProfileDir = path.join(stagingDir, 'Default');
    secureDir(stagingProfileDir);
    secureDir(path.join(stagingProfileDir, 'Network'));

    const filesCopied: string[] = [];
    const warnings: BrowserProfileCopyWarning[] = [];
    const copiedRelative = new Set<string>();
    let authDbCopied = 0;

    await fs.promises.writeFile(
      path.join(stagingDir, 'Local State'),
      rewriteLocalStateForManagedDefault(localStateRaw),
      'utf8',
    );
    filesCopied.push('Local State');

    for (const relative of AUTH_DB_RELATIVE_PATHS) {
      const src = path.join(sourceProfileDir, relative);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(stagingProfileDir, relative);
      const optionalDatabase = OPTIONAL_BROWSER_PROFILE_DATABASES.find((name) => name === relative);
      try {
        await copySqliteDatabase(src, dest, optionalDatabase !== undefined);
        if (relative === 'Web Data') removeCopiedBrowserTokens(dest);
        filesCopied.push(path.join('Default', relative));
        copiedRelative.add(relative);
        authDbCopied += 1;
      } catch (err) {
        if (optionalDatabase) {
          removeSqliteAndSidecars(dest);
          warnings.push({ database: optionalDatabase, reason: copyWarningReason(err) });
          continue;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (isPermissionDenied(err) && platform !== 'win32') throwReadDenied();
        if (
          isDatabaseLocked(err) ||
          (platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))
        ) {
          throw new RealProfileError(
            'PROFILE_LOCKED',
            'Chrome is locking its cookie database. Quit Chrome completely and try again.',
          );
        }
        throw new RealProfileError(
          'COPY_FAILED',
          `Failed to copy ${relative} from the system browser profile.`,
        );
      }
    }

    const copiedCookie =
      copiedRelative.has('Cookies') || copiedRelative.has(path.join('Network', 'Cookies'));
    if (!copiedCookie || authDbCopied === 0) {
      throw new RealProfileError(
        'NO_AUTH_DB',
        'Could not copy cookie or login databases from the system browser profile.',
      );
    }

    for (const relative of PLAIN_PROFILE_FILES) {
      const src = path.join(sourceProfileDir, relative);
      const sourceRaw = readFileIfExists(src);
      const dest = path.join(stagingProfileDir, relative);
      const merged = mergeManagedPreferences(
        sourceRaw,
        readFileIfExists(path.join(destDir, 'Default', relative)),
      );
      await fs.promises.writeFile(dest, merged, 'utf8');
      filesCopied.push(path.join('Default', relative));
      copiedRelative.add(relative);
    }

    const stagedMarker = completeMarkerPath(stagingDir);
    const marker = completeMarkerPath(destDir);
    fs.writeFileSync(stagedMarker, JSON.stringify({ sourceProfile, sourceKind: options.source.kind }), 'utf8');
    options.assertBeforePublish?.();
    publishStagedSnapshot({ stagingDir, destDir, copiedRelative });
    fs.renameSync(stagedMarker, marker);
    const discard = options.assertBeforePublish
      ? captureSnapshotCleanup(marker, filesCopied.map(relative => path.join(destDir, relative)))
      : undefined;

    return {
      destDir,
      sourceKind: options.source.kind,
      sourceProfile,
      filesCopied,
      ...(warnings.length ? { warnings } : {}),
      ...(discard ? { discard } : {}),
    };
  } finally {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function captureSnapshotCleanup(marker: string, files: readonly string[]): () => void {
  const identity = (file: string) => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() ? [stat.dev, stat.ino, stat.birthtimeNs].join(':') : null;
  };
  const markerIdentity = identity(marker);
  const owned = [...files.flatMap(file => [file, ...SQLITE_SIDECARS.map(suffix => file + suffix)]), marker]
    .flatMap(file => {
      const publishedIdentity = identity(file);
      return publishedIdentity ? [{ file, publishedIdentity }] : [];
    });
  return () => {
    for (const { file, publishedIdentity } of owned) {
      if (markerIdentity === null || identity(marker) !== markerIdentity) break;
      if (identity(file) === publishedIdentity) fs.rmSync(file, { force: true });
    }
  };
}

function completeMarkerPath(destDir: string): string {
  return path.join(destDir, COMPLETE_MARKER);
}

function isManagedCdpPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= MANAGED_CDP_PORT &&
    port < MANAGED_CDP_PORT + 20
  );
}

/** CDP port last used for Cindy-real, stored on the existing complete marker. */
export function readCopiedLoginsCdpPort(runtimeDir: string): number | null {
  if (!runtimeDir) return null;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(completeMarkerPath(realProfileDestDir(runtimeDir)), 'utf8'),
    ) as {
      cdpPort?: unknown;
    };
    return isManagedCdpPort(parsed.cdpPort) ? parsed.cdpPort : null;
  } catch {
    return null;
  }
}

export function rememberCopiedLoginsCdpPort(runtimeDir: string, port: number): void {
  if (!runtimeDir || !isManagedCdpPort(port)) return;
  const file = completeMarkerPath(realProfileDestDir(runtimeDir));
  if (!fs.existsSync(file)) return;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  fs.writeFileSync(file, JSON.stringify({ ...parsed, cdpPort: port }), 'utf8');
}

export function cleanupRealProfileSnapshots(runtimeDir: string): void {
  const profileDir = realProfileProfileDir(runtimeDir);
  if (path.basename(profileDir) !== REAL_MANAGED_PROFILE) return;
  if (!fs.existsSync(profileDir)) return;
  fs.rmSync(profileDir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}

/**
 * Delete the Cindy-real copy, then run `then`. If delete throws, `then` does
 * not run — Settings must keep consent on so the user can retry.
 */
export function cleanupCopiedLoginsThen(runtimeDir: string | null, then: () => void): void {
  if (runtimeDir) cleanupRealProfileSnapshots(runtimeDir);
  then();
}
