import { selectLocalFile, stageLocalFiles } from '../cindy-files/localFileActionsCore.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES } from '@cindy/plugin-protocol';
import { CINDY_PACKAGE_MANIFEST, CindyFileError, isCindyPackagePath, parseCindyPackageManifest, type CindyThemePackageManifest } from '../../shared/cindyFile';
import { parseLocalThemeDocument, isLocalThemeId, LOCAL_THEME_ID_MAX_LENGTH, LOCAL_THEME_SUFFIX, type LocalThemeDocument, type LocalThemeRemoveResult } from '../../shared/local-themes';
import { appearanceResourceReferences, type AppearanceResourceDefinition } from '../../shared/appearanceDefinition';
import { APPEARANCE_RESOURCE_MAX_BYTES, inspectAppearanceResource, prepareAppearanceResource } from '../appearance/resources';
import { CINDY_MANIFEST_MAX_BYTES, readCindyZipEntry, type InspectedCindyFile } from '../cindy-files/cindyFilesCore';
import { atomicWriteFileSync, renameSyncWithRetry } from '../utils/atomicWriteFile';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { isRealPathWithinRoot, readBoundedFileNoFollow, readBoundedFileNoFollowSync } from '../utils/readBoundedFile';
import { createLogger } from '../logger';

const log = createLogger('local-themes/packages');
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,31}$/;

function safeErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && SAFE_ERROR_CODE_RE.test(code) ? code : 'UNKNOWN';
}

const PACKAGES_DIR = '.packages';
const INSTALL_INDEX = 'installed.json';
const INDEX_MAX_BYTES = 1024 * 1024;

interface InstalledThemeReference {
  id: string;
  packageSha256: string;
  themePath: string;
}
const THEME_MAX_BYTES = 1024 * 1024;
export const THEME_BRAND_MAX_BYTES = 20 * 1024 * 1024;
export const THEME_BRAND_MAX_PIXELS = 8_000_000;

export type PackagedThemeEntry = { file: string; theme: LocalThemeDocument; assetRoot: string; packageSha256: string } | { file: string; error: string };

function packageFilePath(root: string, relative: string): string {
  if (!isCindyPackagePath(relative)) throw new CindyFileError('invalid');
  let current = root;
  const parts = relative.split('/');
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new CindyFileError('invalid');
    }
  }
  if (!isRealPathWithinRoot(fs.realpathSync.native(current), root)) throw new CindyFileError('invalid');
  return current;
}

function packageDirectory(parent: string, name: string): string {
  const dir = path.join(parent, name);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CindyFileError('invalid');
  const real = fs.realpathSync.native(dir);
  if (!isRealPathWithinRoot(real, parent)) throw new CindyFileError('invalid');
  return real;
}

function assertPackageTreeHasNoLinks(dir: string): void {
  for (const name of fs.readdirSync(dir)) {
    const entry = path.join(dir, name);
    const stat = fs.lstatSync(entry);
    if (stat.isDirectory() && !stat.isSymbolicLink()) assertPackageTreeHasNoLinks(entry);
    else if (!stat.isFile()) throw new CindyFileError('invalid');
  }
}

function parseTheme(raw: unknown, manifest: CindyThemePackageManifest): LocalThemeDocument {
  try {
    const theme = parseLocalThemeDocument(manifest.formatVersion === 2 ? raw : withoutLegacyDecorations(raw), true);
    if (theme.appearance && manifest.formatVersion !== 2) throw new CindyFileError('invalid');
    for (const asset of Object.values(theme.brand ?? {})) {
      if (!isCindyPackagePath(asset)) throw new CindyFileError('invalid');
    }
    for (const ref of appearanceResourceReferences(theme.appearance ?? {})) {
      const resource = manifest.resources?.find(r => `asset:${r.id}` === ref.reference);
      if (!resource || (ref.kind === 'wallpaper' ? resource.kind === 'font' : resource.kind !== ref.kind)) throw new CindyFileError('invalid');
    }
    return theme;
  } catch { throw new CindyFileError('invalid'); }
}

function withoutLegacyDecorations(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { decorations: _decorations, ...rest } = raw as Record<string, unknown>;
  void _decorations;
  return rest;
}

function checkVariants(themes: LocalThemeDocument[]): void {
  const ids = new Set<string>();
  const variants = new Set<string>();
  for (const theme of themes) {
    const variant = JSON.stringify([theme.family ? 'family' : 'id', theme.family ?? theme.id, theme.type]);
    if (ids.has(theme.id) || variants.has(variant)) throw new CindyFileError('invalid');
    ids.add(theme.id);
    variants.add(variant);
  }
}

function readInstalledReferences(packages: string): InstalledThemeReference[] {
  let bytes: Buffer | undefined;
  for (const name of [INSTALL_INDEX, `${INSTALL_INDEX}.bak`]) {
    try {
      const content = readBoundedFileNoFollowSync(path.join(packages, name), INDEX_MAX_BYTES, { containWithin: packages });
      if (!content) throw new CindyFileError('invalid');
      bytes = content;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (!bytes) return [];
  const parsed = JSON.parse(bytes.toString('utf8'));
  if (!parsed || parsed.formatVersion !== 1 || !Array.isArray(parsed.themes)) throw new CindyFileError('invalid');
  const ids = new Set<string>();
  return parsed.themes.map((entry: unknown): InstalledThemeReference => {
    if (!entry || typeof entry !== 'object') throw new CindyFileError('invalid');
    const ref = entry as InstalledThemeReference;
    if (typeof ref.id !== 'string' || !ref.id.trim() || ids.has(ref.id)
      || typeof ref.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.packageSha256)
      || !isCindyPackagePath(ref.themePath)) throw new CindyFileError('invalid');
    ids.add(ref.id);
    return { id: ref.id, packageSha256: ref.packageSha256, themePath: ref.themePath };
  });
}

export function readPackagedThemesSync(themesDir: string): PackagedThemeEntry[] {
  const result: PackagedThemeEntry[] = [];
  const root = fs.realpathSync.native(themesDir);
  let packages: string;
  let installed: InstalledThemeReference[];
  try {
    packages = packageDirectory(root, PACKAGES_DIR);
    installed = readInstalledReferences(packages);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
    return [{ file: path.join(PACKAGES_DIR, INSTALL_INDEX), error: 'Cannot read installed theme references.' }];
  }
  const byPackage = new Map<string, InstalledThemeReference[]>();
  for (const ref of installed) {
    const group = byPackage.get(ref.packageSha256) ?? [];
    group.push(ref);
    byPackage.set(ref.packageSha256, group);
  }
  for (const [hash, references] of byPackage) {
    const file = path.join(PACKAGES_DIR, hash, CINDY_PACKAGE_MANIFEST);
    try {
      const dir = packageDirectory(packages, hash);
      const manifestBytes = readBoundedFileNoFollowSync(packageFilePath(dir, CINDY_PACKAGE_MANIFEST), CINDY_MANIFEST_MAX_BYTES, { containWithin: dir });
      if (!manifestBytes) throw new CindyFileError('invalid');
      const manifest = parseCindyPackageManifest(JSON.parse(manifestBytes.toString('utf8')));
      const themes = references.map(ref => {
        if (!manifest.themes.includes(ref.themePath)) throw new CindyFileError('invalid');
        const bytes = readBoundedFileNoFollowSync(packageFilePath(dir, ref.themePath), THEME_MAX_BYTES, { containWithin: dir });
        if (!bytes) throw new CindyFileError('invalid');
        const theme = parseTheme(JSON.parse(bytes.toString('utf8')), manifest);
        if (theme.id !== ref.id) throw new CindyFileError('invalid');
        return theme;
      });
      checkVariants(themes);
      for (const resource of manifest.resources ?? []) {
        const size = fs.statSync(packageFilePath(dir, resource.path)).size;
        if (!size || size > APPEARANCE_RESOURCE_MAX_BYTES[resource.kind]) throw new CindyFileError('invalid');
      }
      const entries = themes.map((theme, i): PackagedThemeEntry => ({
        file: path.join(PACKAGES_DIR, hash, references[i].themePath),
        assetRoot: dir,
        packageSha256: hash,
        theme: {
          ...theme,
          ...(theme.brand ? { brand: Object.fromEntries(Object.entries(theme.brand).map(([key, relative]) => [key, packageFilePath(dir, relative)])) } : {}),
        },
      }));
      result.push(...entries);
    } catch {
      result.push({ file, error: 'Invalid or unsupported installed theme package.' });
    }
  }
  return result;
}

export async function installThemePackage(
  inspected: Extract<InspectedCindyFile, { type: 'theme' }>,
  themesDir: string,
  assertCurrent: () => void = () => {},
  authorizePublish?: () => Promise<void>,
): Promise<string[]> {
  const files = new Map<string, Buffer>();
  let total = 0;
  const read = async (relative: string, limit: number): Promise<Buffer> => {
    const cached = files.get(relative);
    if (cached) {
      if (cached.length > limit) throw new CindyFileError('invalid');
      return cached;
    }
    const entry = inspected.zip.file(inspected.prefix + relative);
    if (!entry) throw new CindyFileError('invalid');
    const bytes = await readCindyZipEntry(entry, Math.min(limit, PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES - total));
    if (!bytes.length) throw new CindyFileError('invalid');
    total += bytes.length;
    files.set(relative, bytes);
    return bytes;
  };
  await read(CINDY_PACKAGE_MANIFEST, CINDY_MANIFEST_MAX_BYTES);
  const themes: LocalThemeDocument[] = [];
  const checkedBrands = new Set<string>();
  for (const relative of inspected.manifest.themes) {
    let raw: unknown;
    try { raw = JSON.parse((await read(relative, THEME_MAX_BYTES)).toString('utf8')); }
    catch { throw new CindyFileError('invalid'); }
    if (inspected.manifest.formatVersion !== 2 && raw && typeof raw === 'object' && Object.hasOwn(raw, 'decorations')) {
      throw new CindyFileError('invalid');
    }
    const theme = parseTheme(raw, inspected.manifest);
    if (theme.id.length + LOCAL_THEME_SUFFIX.length > LOCAL_THEME_ID_MAX_LENGTH) throw new CindyFileError('invalid');
    for (const asset of Object.values(theme.brand ?? {})) {
      const bytes = await read(asset, THEME_BRAND_MAX_BYTES);
      if (checkedBrands.has(asset)) continue;
      try {
        const { default: sharp } = await import('sharp');
        const metadata = await sharp(bytes, { limitInputPixels: THEME_BRAND_MAX_PIXELS }).metadata();
        if (!metadata.width || !metadata.height || metadata.width * metadata.height > THEME_BRAND_MAX_PIXELS) throw new CindyFileError('invalid');
      } catch { throw new CindyFileError('invalid'); }
      checkedBrands.add(asset);
    }
    themes.push(theme);
  }
  checkVariants(themes);
  try {
    for (const resource of inspected.manifest.resources ?? []) {
      await prepareAppearanceResource(await read(resource.path, APPEARANCE_RESOURCE_MAX_BYTES[resource.kind]), resource.kind);
    }
  } catch { throw new CindyFileError('invalid'); }
  for (const relative of files.keys()) {
    const parts = relative.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (files.has(parts.slice(0, i).join('/'))) throw new CindyFileError('invalid');
    }
  }
  assertCurrent();
  await fs.promises.mkdir(themesDir, { recursive: true });
  const root = await fs.promises.realpath(themesDir);
  assertCurrent();
  await fs.promises.mkdir(path.join(root, PACKAGES_DIR), { recursive: true, mode: 0o700 });
  const packages = packageDirectory(root, PACKAGES_DIR);
  return withCrossProcessLock(path.join(packages, 'install.lock'), { label: 'theme-install', beforeAttempt: assertCurrent }, async (status) => {
    if (!status.held) throw new Error('Theme installation is busy in another process');
    assertCurrent();
    const current = readInstalledReferences(packages);
    const target = path.join(packages, inspected.packageSha256);
    const names = [...new Set(themes.map(theme => theme.name))];
    const checked = new Map<string, NonNullable<ReturnType<typeof selectLocalFile>>>();
    const commit = () => {
      assertCurrent();
      const next = new Map(current.map(ref => [ref.id, ref]));
      themes.forEach((theme, i) => next.set(theme.id, {
        id: theme.id, packageSha256: inspected.packageSha256, themePath: inspected.manifest.themes[i],
      }));
      const content = JSON.stringify({ formatVersion: 1, themes: [...next.values()] });
      if (Buffer.byteLength(content) > INDEX_MAX_BYTES) throw new CindyFileError('invalid');
      assertCurrent();
      packageDirectory(root, PACKAGES_DIR);
      const index = path.join(packages, INSTALL_INDEX);
      const matches = () => readBoundedFileNoFollowSync(index, INDEX_MAX_BYTES, { containWithin: packages })?.equals(Buffer.from(content));
      const beforeWrite = () => {
        assertCurrent();
        if (packageDirectory(root, PACKAGES_DIR) !== packages) throw new CindyFileError('invalid');
        for (const entry of checked.values()) if (!entry.current()) throw new CindyFileError('invalid');
      };
      beforeWrite();
      if (!fs.existsSync(index) || !matches()) {
        atomicWriteFileSync(index, content, { beforeWrite, durable: true });
        if (!matches()) throw new CindyFileError('invalid');
      }
      return names;
    };
    const verifyExisting = async () => {
      const dir = packageDirectory(packages, inspected.packageSha256);
      for (const [relative, bytes] of files) {
        assertCurrent();
        const file = packageFilePath(dir, relative);
        const selection = selectLocalFile(file);
        const existing = await readBoundedFileNoFollow(file, bytes.length, { containWithin: dir });
        if (!existing?.equals(bytes) || !selection?.current()) throw new CindyFileError('invalid');
        checked.set(relative, selection);
      }
    };
    const assertRepairable = () => assertPackageTreeHasNoLinks(packageDirectory(packages, inspected.packageSha256));
    let damaged = false;
    if (fs.existsSync(target)) {
      try { await verifyExisting(); }
      catch (error) {
        assertCurrent();
        if (!(error instanceof CindyFileError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        assertRepairable();
        damaged = true;
      }
      if (!damaged) {
        await authorizePublish?.();
        return commit();
      }
    }
    assertCurrent();
    const stage = stageLocalFiles(packages, '.staging-');
    try {
      for (const [relative, bytes] of files) {
        assertCurrent();
        stage.write(relative, bytes, 0o600);
      }
      assertCurrent();
      packageDirectory(root, PACKAGES_DIR);
      await authorizePublish?.();
      stage.verifyContents();
      assertCurrent();
      if (damaged) {
        assertRepairable();
        const quarantine = path.join(packages, `.damaged-${crypto.randomUUID()}`);
        renameSyncWithRetry(target, quarantine, true);
        try { renameSyncWithRetry(stage.root, target, true); }
        catch (error) {
          try { renameSyncWithRetry(quarantine, target, true); }
          catch (rollbackError) {
            log.warn(`Damaged theme package replacement failed stage=publish code=${safeErrorCode(error)} stage=rollback code=${safeErrorCode(rollbackError)}`);
          }
          throw error;
        }
        await fs.promises.rm(quarantine, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch((error: unknown) => {
          log.warn(`Damaged theme package cleanup failed stage=quarantine-cleanup code=${safeErrorCode(error)}`);
        });
      } else {
        try { fs.renameSync(stage.root, target); }
        catch (error) {
          if (!fs.existsSync(target)) throw error;
        }
      }
      await verifyExisting();
      return commit();
    } finally {
      stage.cleanup();
    }
  });
}

export async function readThemePackageResource(themesDir: string, id: string, reference: string): Promise<{
  bytes: Buffer; resource: AppearanceResourceDefinition; packageSha256: string; hash: string;
}> {
  const root = fs.realpathSync.native(themesDir);
  const packages = packageDirectory(root, PACKAGES_DIR);
  const ref = readInstalledReferences(packages).find(entry => entry.id === id);
  if (!ref) throw new CindyFileError('invalid');
  const dir = packageDirectory(packages, ref.packageSha256);
  const manifestBytes = readBoundedFileNoFollowSync(packageFilePath(dir, CINDY_PACKAGE_MANIFEST), CINDY_MANIFEST_MAX_BYTES, { containWithin: dir });
  if (!manifestBytes) throw new CindyFileError('invalid');
  const manifest = parseCindyPackageManifest(JSON.parse(manifestBytes.toString('utf8')));
  const resource = manifest.resources?.find(entry => `asset:${entry.id}` === reference);
  if (!resource) throw new CindyFileError('invalid');
  const bytes = await readBoundedFileNoFollow(packageFilePath(dir, resource.path), APPEARANCE_RESOURCE_MAX_BYTES[resource.kind], { containWithin: dir });
  if (!bytes) throw new CindyFileError('invalid');
  const { hash } = inspectAppearanceResource(bytes, resource.kind);
  return { bytes, resource, packageSha256: ref.packageSha256, hash };
}

export async function removeInstalledTheme(themeId: string, themesDir: string): Promise<LocalThemeRemoveResult> {
  if (typeof themeId !== 'string' || themeId.length > LOCAL_THEME_ID_MAX_LENGTH || !isLocalThemeId(themeId)) {
    return { success: false, code: 'THEME_REMOVE_INVALID' };
  }
  const rawId = themeId.slice(0, -LOCAL_THEME_SUFFIX.length);
  if (!rawId.trim()) return { success: false, code: 'THEME_REMOVE_INVALID' };
  let root: string;
  let packages: string;
  try {
    root = fs.realpathSync.native(themesDir);
    packages = packageDirectory(root, PACKAGES_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { success: false, code: 'THEME_REMOVE_NOT_FOUND' };
    log.warn('Could not open installed theme packages for removal:', error);
    return { success: false, code: 'THEME_REMOVE_FAILED' };
  }
  try {
    return await withCrossProcessLock(path.join(packages, 'install.lock'), { label: 'theme-install' }, async (status) => {
      if (!status.held) return { success: false, code: 'THEME_REMOVE_BUSY' };
      if (packageDirectory(root, PACKAGES_DIR) !== packages) return { success: false, code: 'THEME_REMOVE_FAILED' };
      const current = readInstalledReferences(packages);
      const removed = current.find(ref => ref.id === rawId);
      if (!removed) return { success: false, code: 'THEME_REMOVE_NOT_FOUND' };
      const remaining = current.filter(ref => ref.id !== rawId);
      let packageDir: string | null = null;
      if (!remaining.some(ref => ref.packageSha256 === removed.packageSha256)) {
        try {
          packageDir = packageDirectory(packages, removed.packageSha256);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const content = JSON.stringify({ formatVersion: 1, themes: remaining });
      if (Buffer.byteLength(content) > INDEX_MAX_BYTES) return { success: false, code: 'THEME_REMOVE_FAILED' };
      const index = path.join(packages, INSTALL_INDEX);
      const matches = () => readBoundedFileNoFollowSync(index, INDEX_MAX_BYTES, { containWithin: packages })?.equals(Buffer.from(content));
      const beforeWrite = () => {
        if (packageDirectory(root, PACKAGES_DIR) !== packages) throw new CindyFileError('invalid');
      };
      beforeWrite();
      if (!fs.existsSync(index) || !matches()) {
        atomicWriteFileSync(index, content, { beforeWrite, durable: true });
        if (!matches()) throw new CindyFileError('invalid');
      }
      let packageRemoved = false;
      if (packageDir) {
        try {
          fs.rmSync(packageDir, { recursive: true, force: false, maxRetries: 3, retryDelay: 20 });
          packageRemoved = true;
        } catch (error) {
          log.warn(`Removed theme reference but could not clean package ${removed.packageSha256}:`, error);
        }
      }
      return { success: true, id: themeId, packageRemoved };
    });
  } catch (error) {
    log.warn('Could not remove installed theme:', error);
    return { success: false, code: 'THEME_REMOVE_FAILED' };
  }
}
