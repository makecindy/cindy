import { observeFileRead } from '@cindy/maker-core/observability';
import { builtInSkillsRoot, sharedBuiltInSkillsRoot, validActiveBundle } from './built-in-skill-activation';
export { builtInSkillsRoot, sharedBuiltInSkillsRoot, canonicalBuiltInSkillActivationPath } from './built-in-skill-activation';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSkillCommand } from '@cindy/maker-core';
import { observeEngineSpan, observeEngineEvent } from '@cindy/maker-core/observability';
import {
  CINDY_LEARN_NAME,
  CINDY_SKILL_CREATOR_NAME,
  CINDY_BUILT_IN_SKILL_NAMES,
  CINDY_PLUGIN_CREATOR_NAME,
  CINDY_THEME_CREATOR_NAME,
} from '../../shared/cindyBuiltInSkills';
import { withSkillMutation } from '../skillhub/sharedMutationLease';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import { atomicReplaceWindowsDirectoryEntry } from '../windowsAtomicRename.js';

export const BUILT_IN_SKILL_CREATOR_NAME = CINDY_SKILL_CREATOR_NAME;
export const BUILT_IN_LEARN_SKILL_NAME = CINDY_LEARN_NAME;

const BUILT_IN_SKILL_NAMES = CINDY_BUILT_IN_SKILL_NAMES;
const MANIFEST_FILE = '.cindy-system-skills.json';
const VERSIONS_DIRECTORY = '.versions';
const ACTIVE_BUNDLE_LINK = '.active';
const BUILT_IN_SKILL_MUTATION_WAIT_MS = 5_000;
/**
 * Compatibility floor for historical hand-incremented bundles; never lower it.
 * The version is this base plus the number of record files shipped in
 * `<bundled root>/_versions/`, see readBuiltInSkillsBundleVersion.
 */
export const BUILT_IN_SKILLS_BUNDLE_VERSION_BASE = 108;
/** Directory beside the bundled Skills holding one record file per bundle change. */
export const BUILT_IN_SKILLS_VERSION_RECORDS_DIRECTORY = '_versions';
const PLUGIN_CREATOR_FIRST_BUNDLE_VERSION = 13;
const THEME_CREATOR_FIRST_BUNDLE_VERSION = 113;

export interface BuiltInSkillDescriptor {
  name: string;
  absolutePath: string;
  /** Profile-owned discovery projection (legacy field name); never a user-global path. */
  nativeClaudePath: string;
}

export interface PrepareBuiltInSkillsOptions {
  bundledRoot: string;
  userDataDir: string;
  appDataDir?: string;
  homeDir?: string;
  bundleVersion?: number;
  withSharedMutation?: typeof withSkillMutation;
  replaceDirectoryEntryAtomically?: AtomicReplaceDirectoryEntry;
}

export interface PrepareBuiltInSkillsResult {
  descriptors: BuiltInSkillDescriptor[];
  /** True only when every descriptor is backed by the active manifest's recorded bytes. */
  projectionSafe: boolean;
  changed: boolean;
  warnings: string[];
  /**
   * Subset of `warnings` describing stable state that retrying cannot clear (for example,
   * preserving a verified newer installed bundle on an older build). Callers may cache past
   * them and report each distinct set once instead of on every run.
   */
  persistentWarnings: string[];
}

export interface RefreshBuiltInClaudeSkillLinksOptions {
  userDataDir: string;
  appDataDir?: string;
  homeDir?: string;
  descriptors?: readonly BuiltInSkillDescriptor[];
  withSharedMutation?: typeof withSkillMutation;
  replaceDirectoryEntryAtomically?: AtomicReplaceDirectoryEntry;
}

export interface RefreshBuiltInSharedSkillLinksOptions {
  userDataDir: string;
  appDataDir?: string;
  homeDir?: string;
  descriptors?: readonly BuiltInSkillDescriptor[];
  withSharedMutation?: typeof withSkillMutation;
  replaceDirectoryEntryAtomically?: AtomicReplaceDirectoryEntry;
}

type AtomicReplaceDirectoryEntry = (source: string, destination: string) => Promise<void>;

export interface RefreshBuiltInClaudeSkillLinksResult {
  changed: boolean;
  /** False only when a Cindy-managed projection could not be made usable. */
  complete: boolean;
  warnings: string[];
}

export type RefreshBuiltInSharedSkillLinksResult = RefreshBuiltInClaudeSkillLinksResult;

interface MaterializationManifest {
  schemaVersion: 2 | 3;
  bundleVersion: number;
  fingerprints: Record<string, string>;
  activeBundle?: string;
}

interface PublishedMaterializationManifest extends MaterializationManifest {
  schemaVersion: 3;
  activeBundle: string;
}

/** Releases before each creator legitimately omit that Skill. */
function committedSkillDescriptors(
  descriptors: BuiltInSkillDescriptor[],
  manifest: MaterializationManifest,
): BuiltInSkillDescriptor[] {
  return descriptors.filter((descriptor) => !(
    (descriptor.name === CINDY_PLUGIN_CREATOR_NAME
      && manifest.bundleVersion < PLUGIN_CREATOR_FIRST_BUNDLE_VERSION
      || descriptor.name === CINDY_THEME_CREATOR_NAME
      && manifest.bundleVersion < THEME_CREATOR_FIRST_BUNDLE_VERSION)
    && !Object.prototype.hasOwnProperty.call(manifest.fingerprints, descriptor.name)
  ));
}

export function resolveBundledSystemSkillsRoot(input: {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
}): string {
  return input.isPackaged
    ? path.join(input.resourcesPath, 'system-skills')
    : path.join(input.appPath, 'resources', 'system-skills');
}

export function builtInSkillPluginRoot(userDataDir: string): string {
  return path.join(userDataDir, 'managed-agent-skills', 'cindy');
}

export function builtInSkillDescriptors(
  userDataDir: string,
  appDataDir?: string,
): BuiltInSkillDescriptor[] {
  try {
    const snapshot = readBuiltInSkillSnapshot(userDataDir, appDataDir);
    if (!snapshot) return [];
    for (const descriptor of snapshot.descriptors) {
      if (!fs.lstatSync(descriptor.absolutePath).isDirectory()) return [];
      if (hashDirectorySync(descriptor.absolutePath) !== snapshot.manifest.fingerprints[descriptor.name]) return [];
      if (!fs.lstatSync(path.join(descriptor.absolutePath, 'SKILL.md')).isFile()) return [];
    }
    return snapshot.descriptors;
  } catch {
    return [];
  }
}

const VERIFIED_BUILT_IN_STAMPS_MAX = 8;
const VERIFIED_BUILT_IN_STAMPS_TTL_MS = 5 * 60_000;

interface VerifiedBuiltInBundleStamps {
  raw: string;
  target: string;
  realTarget: string;
  targetDev: number;
  targetIno: number;
  entries: Map<string, fs.BigIntStats>;
  until: number;
}

/**
 * Bounded per-root table of metadata stamps from the last full SHA-256 verification.
 * Subsequent async reads re-verify the manifest, active symlink, and EVERY directory/file
 * `(dev, ino, mode, size, mtimeNs, ctimeNs)` asynchronously via `fsp.lstat`; any mismatch
 * invalidates the entry and falls back to full content hashing.
 */
const verifiedBuiltInBundleStamps = new Map<string, VerifiedBuiltInBundleStamps>();

function sameBigIntStat(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.mode === after.mode
    && before.size === after.size
    && before.mtimeNs === after.mtimeNs
    && before.ctimeNs === after.ctimeNs;
}

async function verifyCachedBundleStampsAsync(entries: ReadonlyMap<string, fs.BigIntStats>): Promise<boolean> {
  const pairs = [...entries.entries()];
  const workerCount = Math.min(4, pairs.length);
  if (workerCount === 0) return false;
  let nextIndex = 0;
  let valid = true;
  const worker = async (): Promise<void> => {
    while (valid) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= pairs.length) return;
      const [entry, before] = pairs[index]!;
      try {
        const after = await fsp.lstat(entry, { bigint: true });
        if (!sameBigIntStat(before, after)) {
          valid = false;
          return;
        }
      } catch {
        valid = false;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return valid;
}

/** List discovery yields during full content verification, without trusting unverified paths. */
export async function builtInSkillDescriptorsAsync(
  userDataDir: string,
  appDataDir?: string,
): Promise<BuiltInSkillDescriptor[]> {
  try {
    const snapshot = readBuiltInSkillSnapshot(userDataDir, appDataDir);
    if (!snapshot) return [];
    const cacheKey = `${snapshot.realTarget}\0${userDataDir}`;
    const cached = verifiedBuiltInBundleStamps.get(cacheKey);
    if (
      cached
      && Date.now() < cached.until
      && cached.raw === snapshot.raw
      && cached.target === snapshot.target
      && cached.realTarget === snapshot.realTarget
      && cached.targetDev === snapshot.targetStat.dev
      && cached.targetIno === snapshot.targetStat.ino
    ) {
      if (await verifyCachedBundleStampsAsync(cached.entries)) {
        const current = readBuiltInSkillSnapshot(userDataDir, appDataDir);
        if (
          current
          && current.raw === snapshot.raw
          && current.target === snapshot.target
          && current.realTarget === snapshot.realTarget
          && current.targetStat.dev === snapshot.targetStat.dev
          && current.targetStat.ino === snapshot.targetStat.ino
        ) {
          // Refresh LRU position.
          verifiedBuiltInBundleStamps.delete(cacheKey);
          verifiedBuiltInBundleStamps.set(cacheKey, cached);
          return snapshot.descriptors;
        }
      }
      verifiedBuiltInBundleStamps.delete(cacheKey);
    }

    const entries = new Map<string, fs.BigIntStats>();
    // Independent Skills can yield together; keep file hashing within each
    // directory ordered and cap I/O at four lanes.
    for (let offset = 0; offset < snapshot.descriptors.length; offset += 4) {
      const verified = await Promise.all(snapshot.descriptors.slice(offset, offset + 4).map(async descriptor => {
        try {
          // Pin reads to the version selected before yielding, not a moving .active link.
          const directory = path.join(snapshot.target, descriptor.name);
          if (!(await fsp.lstat(directory)).isDirectory()) return false;
          if (await hashDirectory(directory, entries) !== snapshot.manifest.fingerprints[descriptor.name]) return false;
          return (await fsp.lstat(path.join(directory, 'SKILL.md'))).isFile();
        } catch {
          return false;
        }
      }));
      if (verified.some(valid => !valid)) return [];
    }
    const current = readBuiltInSkillSnapshot(userDataDir, appDataDir);
    if (!current || current.raw !== snapshot.raw || current.target !== snapshot.target
      || current.realTarget !== snapshot.realTarget
      || current.targetStat.dev !== snapshot.targetStat.dev
      || current.targetStat.ino !== snapshot.targetStat.ino) return [];
    // No further yields: reject edits to an early Skill while a later one was
    // hashing. Recheck metadata, not file contents, to bound synchronous I/O.
    // Directory stamps also detect added/deleted/replaced children; ctime catches
    // same-size writes even when a writer restores the original mtime.
    for (const [entry, before] of entries) {
      const after = fs.lstatSync(entry, { bigint: true });
      if (!sameBigIntStat(before, after)) return [];
    }
    verifiedBuiltInBundleStamps.delete(cacheKey);
    verifiedBuiltInBundleStamps.set(cacheKey, {
      raw: snapshot.raw,
      target: snapshot.target,
      realTarget: snapshot.realTarget,
      targetDev: snapshot.targetStat.dev,
      targetIno: snapshot.targetStat.ino,
      entries,
      until: Date.now() + VERIFIED_BUILT_IN_STAMPS_TTL_MS,
    });
    while (verifiedBuiltInBundleStamps.size > VERIFIED_BUILT_IN_STAMPS_MAX) {
      verifiedBuiltInBundleStamps.delete(verifiedBuiltInBundleStamps.keys().next().value!);
    }
    return snapshot.descriptors;
  } catch {
    return [];
  }
}

function readBuiltInSkillSnapshot(userDataDir: string, appDataDir?: string) {
  const root = appDataDir
    ? sharedBuiltInSkillsRoot(appDataDir)
    : builtInSkillsRoot(userDataDir);
  // These descriptors confer official identity. Never infer trust from a path's
  // existence, including after preparation failed or another process changed it.
  try {
    const raw = readAtomicFileSync(path.join(root, MANIFEST_FILE));
    if (raw === null) return null;
    const manifest = parseManifest(raw);
    if (manifest?.schemaVersion !== 3 || !manifest.activeBundle) return null;
    const active = path.join(root, ACTIVE_BUNDLE_LINK);
    const target = activeBundleTarget(root, manifest.activeBundle);
    if (!fs.lstatSync(active).isSymbolicLink()) return null;
    if (!samePath(path.resolve(root, fs.readlinkSync(active)), target)) return null;
    // A lexical in-root link must not escape through a substituted parent,
    // bundle, or Skill directory either.
    for (const directory of [path.dirname(target), target]) {
      if (!fs.lstatSync(directory).isDirectory()) return null;
    }
    const realTarget = fs.realpathSync.native(target);
    if (!samePath(fs.realpathSync.native(active), realTarget)) return null;
    const targetStat = fs.lstatSync(target);
    if (!targetStat.isDirectory()) return null;
    const descriptors = committedSkillDescriptors(stableBuiltInSkillDescriptors(root, userDataDir), manifest);
    return { raw, manifest, target, realTarget, targetStat, descriptors };
  } catch {
    return null;
  }
}

function builtInSkillDescriptorsAtRoot(
  root: string,
  userDataDir: string,
): BuiltInSkillDescriptor[] {
  return BUILT_IN_SKILL_NAMES.map((name) => ({
    name,
    absolutePath: path.join(root, name),
    nativeClaudePath: path.join(builtInSkillPluginRoot(userDataDir), 'skills', name),
  }));
}

function stableBuiltInSkillDescriptors(
  root: string,
  userDataDir: string,
): BuiltInSkillDescriptor[] {
  return builtInSkillDescriptorsAtRoot(path.join(root, ACTIVE_BUNDLE_LINK), userDataDir);
}

function parseManifest(raw: string): MaterializationManifest | null {
  const parsed = JSON.parse(raw) as Partial<MaterializationManifest>;
  const commonShapeIsValid =
    Number.isSafeInteger(parsed.bundleVersion) &&
    (parsed.bundleVersion ?? 0) >= 0 &&
    parsed.fingerprints &&
    typeof parsed.fingerprints === 'object' &&
    !Array.isArray(parsed.fingerprints) &&
    Object.values(parsed.fingerprints).every((value) => typeof value === 'string');
  if (!commonShapeIsValid) return null;
  if (parsed.schemaVersion === 2) {
    return {
      schemaVersion: 2,
      bundleVersion: parsed.bundleVersion!,
      fingerprints: parsed.fingerprints!,
    };
  }
  if (parsed.schemaVersion === 3 && validActiveBundle(parsed.activeBundle)) {
    return {
      schemaVersion: 3,
      bundleVersion: parsed.bundleVersion!,
      fingerprints: parsed.fingerprints!,
      activeBundle: parsed.activeBundle,
    };
  }
  return null;
}

function activeBuiltInSkillsRoot(root: string): string {
  const active = path.join(root, ACTIVE_BUNDLE_LINK);
  if (fs.existsSync(active)) return active;
  try {
    const raw = readAtomicFileSync(path.join(root, MANIFEST_FILE));
    if (raw === null) return active;
    const manifest = parseManifest(raw);
    // Schema 2 stored bytes directly below root. Keep that legacy view only
    // until preparation migrates it to the stable active indirection.
    return manifest?.schemaVersion === 2 && !isEmptyManifest(manifest) ? root : active;
  } catch {
    // Preparation reports corrupt/unreadable manifests. Other readers use the
    // stable link and never guess an immutable version directory.
    return active;
  }
}

/** Same fingerprint format as materialization, for synchronous identity readers. */
function hashDirectorySync(root: string): string {
  const hash = createHash('sha256');
  const visit = (directory: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      hash.update(entry.isDirectory() ? `d\0${relative}\0` : `f\0${relative}\0`);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) hash.update(observeFileRead('skill.verify', absolute, 'sync', () => fs.readFileSync(absolute)));
      else throw new Error(`unsupported bundled Skill entry: ${relative}`);
    }
  };
  visit(root);
  return hash.digest('hex');
}

async function hashDirectory(root: string, observed?: Map<string, fs.BigIntStats>): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (directory: string): Promise<void> => {
    if (observed) {
      const stat = await fsp.lstat(directory, { bigint: true });
      if (!stat.isDirectory()) throw new Error('bundled Skill directory changed');
      observed.set(directory, stat);
    }
    const entries = await fsp.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      hash.update(entry.isDirectory() ? `d\0${relative}\0` : `f\0${relative}\0`);
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile()) {
        if (observed) {
          const stat = await fsp.lstat(absolute, { bigint: true });
          if (!stat.isFile()) throw new Error('bundled Skill file changed');
          observed.set(absolute, stat);
        }
        hash.update(await observeFileRead('skill.verify', absolute, 'async', () => fsp.readFile(absolute)));
      }
      else throw new Error(`unsupported bundled Skill entry: ${relative}`);
    }
  };
  await visit(root);
  return hash.digest('hex');
}

/** Finish a verification phase before any recovery/publication can mutate it. */
async function readSkillFingerprints(
  descriptors: readonly BuiltInSkillDescriptor[],
): Promise<Map<string, string | null>> {
  const fingerprints = new Map<string, string | null>();
  for (let offset = 0; offset < descriptors.length; offset += 4) {
    const batch = descriptors.slice(offset, offset + 4);
    const results = await Promise.all(batch.map(descriptor =>
      hashDirectory(descriptor.absolutePath).catch(() => null)));
    for (let index = 0; index < batch.length; index++) {
      fingerprints.set(batch[index]!.name, results[index]!);
    }
  }
  return fingerprints;
}

function emptyManifest(): MaterializationManifest {
  return { schemaVersion: 2, bundleVersion: 0, fingerprints: {} };
}

function isEmptyManifest(manifest: MaterializationManifest): boolean {
  return manifest.schemaVersion === 2
    && manifest.bundleVersion === 0
    && Object.keys(manifest.fingerprints).length === 0;
}

async function hasExistingMaterializedSkill(root: string): Promise<boolean> {
  for (const name of BUILT_IN_SKILL_NAMES) {
    try {
      await fsp.lstat(path.join(root, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  try {
    await fsp.lstat(path.join(root, ACTIVE_BUNDLE_LINK));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const versions = await fsp.readdir(path.join(root, VERSIONS_DIRECTORY));
    if (versions.length > 0) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return false;
}

async function readManifest(root: string): Promise<MaterializationManifest> {
  const manifestPath = path.join(root, MANIFEST_FILE);
  let raw: string | null;
  try {
    raw = readAtomicFileSync(manifestPath);
  } catch (error) {
    throw new Error(
      `could not read built-in Skill manifest without risking a downgrade: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (raw === null) {
    if (await hasExistingMaterializedSkill(root)) {
      throw new Error('built-in Skill manifest is missing while materialized Skills still exist');
    }
    return emptyManifest();
  }

  const hasInstalledSkills = await hasExistingMaterializedSkill(root);

  try {
    const parsed = parseManifest(raw);
    if (parsed) return parsed;
  } catch (error) {
    if (hasInstalledSkills) {
      throw new Error(
        `built-in Skill manifest is invalid while materialized Skills still exist: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    return emptyManifest();
  }
  if (hasInstalledSkills) {
    throw new Error(
      'built-in Skill manifest has an invalid shape while materialized Skills still exist',
    );
  }
  return emptyManifest();
}

async function writeManifest(root: string, manifest: MaterializationManifest): Promise<void> {
  const destination = path.join(root, MANIFEST_FILE);
  atomicWriteFileSync(destination, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function materializeSkill(
  source: string,
  destination: string,
  expectedFingerprint: string,
): Promise<boolean> {
  const skillFile = path.join(source, 'SKILL.md');
  if (!(await fsp.stat(skillFile).catch(() => null))?.isFile()) {
    throw new Error(`bundled Skill is missing SKILL.md: ${source}`);
  }

  const root = path.dirname(destination);
  const stage = path.join(root, `.${path.basename(destination)}.stage-${randomUUID()}`);
  const backup = path.join(root, `.${path.basename(destination)}.backup-${randomUUID()}`);
  await fsp.cp(source, stage, { recursive: true, force: true, errorOnExist: false });
  const stagedFingerprint = await hashDirectory(stage).catch(() => null);
  if (stagedFingerprint !== expectedFingerprint) {
    await fsp.rm(stage, { recursive: true, force: true });
    throw new Error(`staged Skill fingerprint mismatch: ${path.basename(destination)}`);
  }
  let movedExisting = false;
  try {
    if (fs.existsSync(destination)) {
      await fsp.rename(destination, backup);
      movedExisting = true;
    }
    await fsp.rename(stage, destination);
  } catch (error) {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => undefined);
    if (movedExisting && !fs.existsSync(destination)) {
      await fsp.rename(backup, destination).catch(() => undefined);
    }
    throw error;
  }
  if (movedExisting) await fsp.rm(backup, { recursive: true, force: true });
  return true;
}

function materializedBundleName(
  bundleVersion: number,
  fingerprints: Readonly<Record<string, string>>,
): string {
  const digest = createHash('sha256');
  for (const name of [...BUILT_IN_SKILL_NAMES].sort()) {
    digest.update(name).update('\0').update(fingerprints[name] ?? '').update('\0');
  }
  return `v${bundleVersion}-${digest.digest('hex').slice(0, 16)}-${randomUUID()}`;
}

async function ensureSkillEntry(
  descriptor: BuiltInSkillDescriptor,
  linkPath: string,
  replaceStaleCindyLink = false,
  legacyUserDataDir?: string,
  appDataDir?: string,
  desiredTarget = descriptor.absolutePath,
  additionalManagedTargets: readonly string[] = [],
  replaceDirectoryEntryAtomically?: AtomicReplaceDirectoryEntry,
): Promise<{ changed: boolean; warning?: string; targetPath?: string }> {
  await fsp.mkdir(path.dirname(linkPath), { recursive: true });

  let currentTarget: string | undefined;
  try {
    const current = await fsp.realpath(linkPath);
    currentTarget = current;
    const expected = await fsp.realpath(desiredTarget);
    if (samePath(current, expected)) {
      if (!replaceStaleCindyLink) return { changed: false };
      const rawTarget = await fsp.readlink(linkPath).catch(() => null);
      if (rawTarget === null) return { changed: false };
      const lexicalTarget = path.isAbsolute(rawTarget)
        ? rawTarget
        : path.resolve(path.dirname(linkPath), rawTarget);
      // A direct immutable-version link can resolve to the same bytes as the
      // stable active link. Still migrate its lexical target so future bundle
      // changes have one publication point.
      if (samePath(lexicalTarget, desiredTarget)) return { changed: false };
    }
  } catch {
    // Inspect the lexical entry below; a missing entry may be created.
  }

  try {
    const stat = await fsp.lstat(linkPath);
    if (
      replaceStaleCindyLink &&
      stat.isSymbolicLink() &&
      await isCindyManagedSystemSkillTarget(
        linkPath,
        descriptor,
        legacyUserDataDir,
        appDataDir,
        additionalManagedTargets,
      )
    ) {
      const replacement = `${linkPath}.next-${randomUUID()}`;
      await fsp.symlink(
        desiredTarget,
        replacement,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      try {
        await replaceDirectoryEntry(
          replacement,
          linkPath,
          replaceDirectoryEntryAtomically,
        );
      } catch (error) {
        await fsp.rm(replacement, { force: true }).catch(() => undefined);
        throw error;
      }
      return { changed: true, targetPath: desiredTarget };
    }
    return {
      changed: false,
      warning: `built-in Skill ${descriptor.name} was not linked because ${linkPath} is already owned by the user`,
      ...(currentTarget ? { targetPath: currentTarget } : {}),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  await fsp.symlink(
    desiredTarget,
    linkPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  return { changed: true, targetPath: desiredTarget };
}

async function isCindyManagedSystemSkillTarget(
  linkPath: string,
  descriptor: BuiltInSkillDescriptor,
  legacyUserDataDir?: string,
  appDataDir?: string,
  additionalManagedTargets: readonly string[] = [],
): Promise<boolean> {
  try {
    const rawTarget = await fsp.readlink(linkPath);
    const target = path.isAbsolute(rawTarget)
      ? rawTarget
      : path.resolve(path.dirname(linkPath), rawTarget);
    if (samePath(target, descriptor.absolutePath)) return true;
    if (additionalManagedTargets.some((managedTarget) => samePath(target, managedTarget))) {
      return true;
    }
    const managedRoots = [
      ...(legacyUserDataDir ? [builtInSkillsRoot(legacyUserDataDir)] : []),
      ...(appDataDir ? [sharedBuiltInSkillsRoot(appDataDir)] : []),
    ];
    for (const root of managedRoots) {
      if (samePath(target, path.join(root, descriptor.name))) return true;
      if (samePath(target, path.join(root, ACTIVE_BUNDLE_LINK, descriptor.name))) return true;
      const relative = path.relative(
        realPathOrNormalized(path.join(root, VERSIONS_DIRECTORY)),
        realPathOrNormalized(target),
      );
      const segments = relative.split(path.sep);
      if (
        segments.length === 2 &&
        validActiveBundle(segments[0]) &&
        segments[1] === descriptor.name
      ) return true;
    }

    const targetRoot = path.dirname(target);
    if (
      path.basename(target) !== descriptor.name ||
      path.basename(targetRoot) !== 'system-skills'
    ) {
      return false;
    }

    // Migrate links created by the first implementation even after their old
    // profile directory was deleted. The exact appData child + Cindy profile
    // shape is deliberately narrower than an arbitrary `system-skills` link.
    if (appDataDir) {
      const profileDir = path.dirname(targetRoot);
      const profileName = path.basename(profileDir);
      if (
        samePath(path.dirname(profileDir), appDataDir) &&
        /^Cindy(?:Global|Dev)?(?:[-.][A-Za-z0-9._-]+)?$/.test(profileName)
      ) return true;
    }

    return false;
  } catch {
    return false;
  }
}

function normalizeForCompare(value: string): string {
  const withoutWindowsNamespace = process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : value;
  const resolved = path.resolve(withoutWindowsNamespace);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right);
}

async function replaceDirectoryEntry(
  replacement: string,
  destination: string,
  replaceAtomically?: AtomicReplaceDirectoryEntry,
): Promise<void> {
  const destinationExists = await fsp.lstat(destination)
    .then(() => true)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
  if (destinationExists && (process.platform === 'win32' || replaceAtomically)) {
    await (replaceAtomically ?? atomicReplaceWindowsDirectoryEntry)(replacement, destination);
    return;
  }
  await fsp.rename(replacement, destination);
}

function activeBundleTarget(root: string, bundle: string): string {
  return path.join(root, VERSIONS_DIRECTORY, bundle);
}

type ActiveBundlePointer =
  | { kind: 'missing' }
  | { kind: 'valid'; bundle: string }
  | { kind: 'stale' };

async function inspectActiveBundlePointer(root: string): Promise<ActiveBundlePointer> {
  const activePath = path.join(root, ACTIVE_BUNDLE_LINK);
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(activePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  if (!stat.isSymbolicLink()) {
    throw new Error(`built-in Skill active pointer is not a link: ${activePath}`);
  }
  const rawTarget = await fsp.readlink(activePath);
  const target = path.isAbsolute(rawTarget)
    ? rawTarget
    : path.resolve(root, rawTarget);
  const relative = path.relative(
    realPathOrNormalized(path.join(root, VERSIONS_DIRECTORY)),
    realPathOrNormalized(target),
  );
  const segments = relative.split(path.sep);
  if (segments.length !== 1 || !validActiveBundle(segments[0])) {
    // The entry is still Cindy's pointer shape, so recover it like any other
    // stale publication. A non-link entry remains user-owned and is rejected
    // above rather than overwritten.
    return { kind: 'stale' };
  }
  return { kind: 'valid', bundle: segments[0] };
}

async function switchActiveBundle(
  root: string,
  bundle: string,
  replaceDirectoryEntryAtomically?: AtomicReplaceDirectoryEntry,
): Promise<boolean> {
  const target = activeBundleTarget(root, bundle);
  if (!(await fsp.stat(target).catch(() => null))?.isDirectory()) {
    throw new Error(`built-in Skill bundle is unavailable: ${target}`);
  }
  const activePointer = await inspectActiveBundlePointer(root);
  if (activePointer.kind === 'valid' && activePointer.bundle === bundle) return false;

  const activePath = path.join(root, ACTIVE_BUNDLE_LINK);
  const replacement = `${activePath}.next-${randomUUID()}`;
  await fsp.symlink(target, replacement, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await replaceDirectoryEntry(
      replacement,
      activePath,
      replaceDirectoryEntryAtomically,
    );
  } catch (error) {
    await fsp.rm(replacement, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}

async function removeActiveBundlePointer(root: string): Promise<boolean> {
  const activePath = path.join(root, ACTIVE_BUNDLE_LINK);
  const activePointer = await inspectActiveBundlePointer(root);
  if (activePointer.kind === 'missing') return false;
  await fsp.unlink(activePath);
  return true;
}

async function ensureSharedEntry(
  descriptor: BuiltInSkillDescriptor,
  legacyUserDataDir: string,
  appDataDir?: string,
  replaceDirectoryEntryAtomically?: AtomicReplaceDirectoryEntry,
): Promise<{ changed: boolean; warning?: string; targetPath?: string }> {
  return ensureSkillEntry(
    descriptor,
    descriptor.nativeClaudePath,
    true,
    legacyUserDataDir,
    appDataDir,
    undefined,
    [],
    replaceDirectoryEntryAtomically,
  );
}

async function refreshBuiltInSharedSkillLinksUnlocked(
  options: Omit<RefreshBuiltInSharedSkillLinksOptions, 'withSharedMutation'>,
): Promise<RefreshBuiltInSharedSkillLinksResult> {
  const descriptors = options.descriptors
    ?? builtInSkillDescriptors(options.userDataDir, options.appDataDir);
  const warnings: string[] = [];
  let changed = false;
  let complete = true;

  for (const descriptor of descriptors) {
    try {
      const linked = await ensureSharedEntry(
        descriptor,
        options.userDataDir,
        options.appDataDir,
        options.replaceDirectoryEntryAtomically,
      );
      changed = linked.changed || changed;
      if (linked.warning) warnings.push(linked.warning);
    } catch (error) {
      complete = false;
      warnings.push(
        `could not expose built-in Skill ${descriptor.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { changed, complete, warnings };
}

/** Refresh private skill projections. Call only inside the stable owner boundary. */
export async function refreshBuiltInSharedSkillLinks(
  options: RefreshBuiltInSharedSkillLinksOptions,
): Promise<RefreshBuiltInSharedSkillLinksResult> {
  const descriptors = options.descriptors
    ?? builtInSkillDescriptors(options.userDataDir, options.appDataDir);
  const mutate = options.withSharedMutation ?? withSkillMutation;
  const refreshed = await mutate(
    descriptors.map((descriptor) => descriptor.name),
    () => refreshBuiltInSharedSkillLinksUnlocked({ ...options, descriptors }),
    { waitMs: BUILT_IN_SKILL_MUTATION_WAIT_MS },
  );
  return refreshed ?? {
    changed: false,
    complete: false,
    warnings: ['could not expose built-in Skills because another Skill mutation is in progress'],
  };
}

function realPathOrNormalized(value: string): string {
  try { return normalizeForCompare(fs.realpathSync.native(value)); }
  catch { return normalizeForCompare(value); }
}

async function realPathOrNormalizedAsync(value: string): Promise<string> {
  try { return normalizeForCompare(await fsp.realpath(value)); }
  catch { return normalizeForCompare(value); }
}

function builtInCommandName(skill: AgentSkillCommand): string {
  return skill.name.startsWith('cindy:') && skill.runtimeCommandName === skill.name
    ? skill.name.slice('cindy:'.length)
    : skill.name;
}

/** Main-owned attestation used by the renderer; names and descriptions are not trusted. */
export function markCindyBuiltInAgentSkills(
  skills: readonly AgentSkillCommand[],
  descriptors: readonly BuiltInSkillDescriptor[],
): AgentSkillCommand[] {
  const trustedSkillFiles = new Map(descriptors.map((descriptor) => [
    descriptor.name,
    realPathOrNormalized(path.join(descriptor.absolutePath, 'SKILL.md')),
  ]));
  return skills.map((skill) => {
    const trustedPath = trustedSkillFiles.get(builtInCommandName(skill));
    const builtIn = Boolean(skill.path && trustedPath && realPathOrNormalized(skill.path) === trustedPath);
    if (builtIn) return { ...skill, builtIn: true };
    if (skill.builtIn === undefined) return skill;
    const rest = { ...skill };
    delete rest.builtIn;
    return rest;
  });
}

const BUILT_IN_IO_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/** Async built-in attestation for IPC paths to avoid synchronous realpath calls on the main loop. */
export async function markCindyBuiltInAgentSkillsAsync(
  skills: readonly AgentSkillCommand[],
  descriptors: readonly BuiltInSkillDescriptor[],
): Promise<AgentSkillCommand[]> {
  if (skills.length === 0) return [];
  const trustedEntries = await mapWithConcurrency(
    descriptors,
    BUILT_IN_IO_CONCURRENCY,
    async (descriptor) => [
      descriptor.name,
      await realPathOrNormalizedAsync(path.join(descriptor.absolutePath, 'SKILL.md')),
    ] as const,
  );
  const trustedSkillFiles = new Map<string, string>(trustedEntries);
  const candidatePaths = new Set<string>();
  for (const skill of skills) {
    if (skill.path && trustedSkillFiles.has(builtInCommandName(skill))) {
      candidatePaths.add(skill.path);
    }
  }
  const resolvedByPath = new Map<string, string>();
  if (candidatePaths.size > 0) {
    const entries = await mapWithConcurrency(
      [...candidatePaths],
      BUILT_IN_IO_CONCURRENCY,
      async (skillPath) => [
        skillPath,
        await realPathOrNormalizedAsync(skillPath),
      ] as const,
    );
    for (const [skillPath, resolved] of entries) resolvedByPath.set(skillPath, resolved);
  }
  return skills.map((skill) => {
    const trustedPath = trustedSkillFiles.get(builtInCommandName(skill));
    const builtIn = Boolean(skill.path && trustedPath && resolvedByPath.get(skill.path) === trustedPath);
    if (builtIn) return { ...skill, builtIn: true };
    if (skill.builtIn === undefined) return skill;
    const rest = { ...skill };
    delete rest.builtIn;
    return rest;
  });
}

/** Mark trusted Cindy entries, then apply the live activation override to those entries only. */
export function activeCindyBuiltInAgentSkills(
  skills: readonly AgentSkillCommand[],
  descriptors: readonly BuiltInSkillDescriptor[],
  isEnabled: (source: string) => boolean,
): AgentSkillCommand[] {
  const descriptorsByName = new Map(descriptors.map((descriptor) => [descriptor.name, descriptor]));
  return markCindyBuiltInAgentSkills(skills, descriptors).filter((skill) => {
    if (skill.builtIn !== true) return true;
    const descriptor = descriptorsByName.get(builtInCommandName(skill));
    return descriptor ? isEnabled(descriptor.absolutePath) : false;
  });
}

/** Async variant of `activeCindyBuiltInAgentSkills` for IPC listing paths. */
export async function activeCindyBuiltInAgentSkillsAsync(
  skills: readonly AgentSkillCommand[],
  descriptors: readonly BuiltInSkillDescriptor[],
  isEnabled: (source: string) => boolean,
): Promise<AgentSkillCommand[]> {
  const descriptorsByName = new Map(descriptors.map((descriptor) => [descriptor.name, descriptor]));
  const marked = await markCindyBuiltInAgentSkillsAsync(skills, descriptors);
  return marked.filter((skill) => {
    if (skill.builtIn !== true) return true;
    const descriptor = descriptorsByName.get(builtInCommandName(skill));
    return descriptor ? isEnabled(descriptor.absolutePath) : false;
  });
}

async function refreshBuiltInClaudeSkillLinksUnlocked(
  options: Omit<RefreshBuiltInClaudeSkillLinksOptions, 'withSharedMutation'>,
): Promise<RefreshBuiltInClaudeSkillLinksResult> {
  const descriptors = options.descriptors
    ?? builtInSkillDescriptors(options.userDataDir, options.appDataDir);
  const warnings: string[] = [];
  let changed = false;
  let complete = true;

  for (const descriptor of descriptors) {
    try {
      const linked = await ensureSkillEntry(descriptor, descriptor.nativeClaudePath, true,
        options.userDataDir, options.appDataDir, undefined, [], options.replaceDirectoryEntryAtomically);
      changed = linked.changed || changed;
      if (linked.warning) { complete = false; warnings.push(linked.warning); }
    } catch (error) {
      complete = false;
      warnings.push(`could not expose built-in Skill ${descriptor.name}: ${String(error)}`);
    }
  }

  return { changed, complete, warnings };
}

/** Refresh private projections used by Cindy's local Claude plugin and other harnesses. */
export async function refreshBuiltInClaudeSkillLinks(
  options: RefreshBuiltInClaudeSkillLinksOptions,
): Promise<RefreshBuiltInClaudeSkillLinksResult> {
  const descriptors = options.descriptors
    ?? builtInSkillDescriptors(options.userDataDir, options.appDataDir);
  const mutate = options.withSharedMutation ?? withSkillMutation;
  const refreshed = await mutate(
    descriptors.map((descriptor) => descriptor.name),
    () => refreshBuiltInClaudeSkillLinksUnlocked({ ...options, descriptors }),
    { waitMs: BUILT_IN_SKILL_MUTATION_WAIT_MS },
  );
  return refreshed ?? {
    changed: false,
    complete: false,
    warnings: ['could not refresh built-in Claude Skills because another Skill mutation is in progress'],
  };
}

/** Remove a legacy directory symlink or Windows junction only while its target matches `expectedTarget`. */
async function unlinkBuiltInDirectoryLink(linkPath: string, expectedTarget: string): Promise<void> {
  if (await fsp.readlink(linkPath) !== expectedTarget) return;
  try {
    await fsp.unlink(linkPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EISDIR')) throw err;
    const current = await fsp.lstat(linkPath);
    if (!current.isSymbolicLink() || await fsp.readlink(linkPath) !== expectedTarget) throw err;
    await fsp.rmdir(linkPath);
  }
}

/** Remove only old Cindy-owned links, inspecting fanout before its source. */
export async function migrateBuiltInGlobalSkillLinks(options: {
  userDataDir: string; appDataDir?: string; homeDir?: string;
}): Promise<string[]> {
  const warnings: string[] = [];
  const home = options.homeDir ?? os.homedir();
  // Descriptors here identify legacy targets, not official identity.
  const root = options.appDataDir ? sharedBuiltInSkillsRoot(options.appDataDir) : builtInSkillsRoot(options.userDataDir);
  for (const descriptor of stableBuiltInSkillDescriptors(root, options.userDataDir)) {
    const shared = path.join(home, '.agents', 'skills', descriptor.name);
    const sharedManaged = await isCindyManagedSystemSkillTarget(shared, descriptor, options.userDataDir, options.appDataDir);
    for (const entry of [path.join(home, '.claude', 'skills', descriptor.name),
      path.join(options.userDataDir, 'claude-home', 'skills', descriptor.name), shared]) {
      try {
        const before = await fsp.readlink(entry);
        if (!await isCindyManagedSystemSkillTarget(entry, descriptor, options.userDataDir, options.appDataDir,
          sharedManaged ? [shared] : [])) continue;
        await unlinkBuiltInDirectoryLink(entry, before);
      } catch (error) {
        if (!['ENOENT', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) warnings.push(String(error));
      }
    }
  }
  return warnings;
}

interface BuiltInProjectionSnapshot {
  path: string;
  kind: 'missing' | 'symlink' | 'other';
  target?: string;
}

function builtInProjectionPaths(
  descriptors: readonly BuiltInSkillDescriptor[],
  homeDir: string,
): string[] {
  return [...new Set(descriptors.flatMap((descriptor) => [
    descriptor.nativeClaudePath,
  ]))];
}

async function captureBuiltInProjectionState(
  descriptors: readonly BuiltInSkillDescriptor[],
  homeDir: string,
): Promise<BuiltInProjectionSnapshot[]> {
  const snapshots: BuiltInProjectionSnapshot[] = [];
  for (const entryPath of builtInProjectionPaths(descriptors, homeDir)) {
    try {
      const stat = await fsp.lstat(entryPath);
      if (stat.isSymbolicLink()) {
        snapshots.push({ path: entryPath, kind: 'symlink', target: await fsp.readlink(entryPath) });
      } else {
        snapshots.push({ path: entryPath, kind: 'other' });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      snapshots.push({ path: entryPath, kind: 'missing' });
    }
  }
  return snapshots;
}

async function restoreBuiltInProjectionState(
  snapshots: readonly BuiltInProjectionSnapshot[],
): Promise<{ complete: boolean; warnings: string[] }> {
  const warnings: string[] = [];
  let complete = true;
  for (const snapshot of snapshots) {
    try {
      const current = await fsp.lstat(snapshot.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (snapshot.kind === 'other') {
        if (!current || current.isSymbolicLink()) {
          throw new Error('a user-owned projection entry changed during activation');
        }
        continue;
      }
      if (current && !current.isSymbolicLink()) {
        throw new Error('a user-owned projection entry appeared during activation');
      }
      if (current) await fsp.unlink(snapshot.path);
      if (snapshot.kind === 'symlink') {
        await fsp.mkdir(path.dirname(snapshot.path), { recursive: true });
        await fsp.symlink(
          snapshot.target!,
          snapshot.path,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
    } catch (error) {
      complete = false;
      warnings.push(
        `could not restore built-in Skill projection ${snapshot.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { complete, warnings };
}

async function removeInactiveBuiltInProjections(
  root: string,
  descriptors: readonly BuiltInSkillDescriptor[],
  homeDir: string,
  allowedDescriptors: readonly BuiltInSkillDescriptor[],
): Promise<{ complete: boolean; warnings: string[] }> {
  const versionsRoot = realPathOrNormalized(path.join(root, VERSIONS_DIRECTORY));
  const activeRoot = normalizeForCompare(path.join(root, ACTIVE_BUNDLE_LINK));
  const allowedRoots = allowedDescriptors.map((descriptor) => (
    realPathOrNormalized(descriptor.absolutePath)
  ));
  const sharedPaths = new Set(descriptors.map((descriptor) => normalizeForCompare(
    path.join(homeDir, '.agents', 'skills', descriptor.name),
  )));
  const warnings: string[] = [];
  let complete = true;
  // Native Claude links can resolve through the shared links, so inspect and
  // remove them first while the full stale chain is still readable.
  for (const entryPath of builtInProjectionPaths(descriptors, homeDir)) {
    try {
      const stat = await fsp.lstat(entryPath);
      if (!stat.isSymbolicLink()) continue;
      const rawTarget = await fsp.readlink(entryPath);
      const lexicalTarget = normalizeForCompare(path.isAbsolute(rawTarget)
        ? rawTarget
        : path.resolve(path.dirname(entryPath), rawTarget));
      let resolvedTarget = true;
      const target = await fsp.realpath(entryPath)
        .then(normalizeForCompare)
        .catch(() => {
          resolvedTarget = false;
          return lexicalTarget;
        });
      const relative = path.relative(versionsRoot, target);
      const activeRelative = path.relative(activeRoot, lexicalTarget);
      const lexicallyPointsIntoActive = activeRelative !== ''
        && activeRelative !== '..'
        && !activeRelative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(activeRelative);
      const pointsIntoAllowedBundle = allowedRoots.some((allowedRoot) => {
        const allowedRelative = path.relative(allowedRoot, target);
        return allowedRelative === '' || (
          allowedRelative !== '..'
          && !allowedRelative.startsWith(`..${path.sep}`)
          && !path.isAbsolute(allowedRelative)
        );
      });
      if (
        (!resolvedTarget && sharedPaths.has(lexicalTarget))
        || (allowedRoots.length === 0 && lexicallyPointsIntoActive)
        || (
          relative !== ''
          && relative !== '..'
          && !relative.startsWith(`..${path.sep}`)
          && !path.isAbsolute(relative)
          && !pointsIntoAllowedBundle
        )
      ) {
        await fsp.unlink(entryPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      complete = false;
      warnings.push(
        `could not remove inactive built-in Skill projection ${entryPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { complete, warnings };
}

async function projectBuiltInSkillLinksUnlocked(
  options: PrepareBuiltInSkillsOptions,
  descriptors: readonly BuiltInSkillDescriptor[],
): Promise<{ changed: boolean; complete: boolean; warnings: string[] }> {
  // All harnesses now share one private projection. Preparing the old shared
  // and Claude branches twice would replace our own still-dangling entry.
  return refreshBuiltInClaudeSkillLinksUnlocked({
    userDataDir: options.userDataDir,
    appDataDir: options.appDataDir,
    descriptors,
    replaceDirectoryEntryAtomically: options.replaceDirectoryEntryAtomically,
  });
}

/**
 * Bundle version of the Skills shipped at `bundledRoot`: the base plus one per
 * `*.md` record in its `_versions/` directory. A change to shipped Skill bytes
 * adds a new record file instead of editing a shared number, so two changes
 * never touch the same line and a merge of both is automatically newer than
 * either. `pnpm check:built-in-skills` keeps the count from going backwards
 * and from being reused for different bytes.
 *
 * A missing or empty directory is an incomplete package, not version zero:
 * guessing low would make this build treat its own Skills as older than the
 * installed ones and silently keep stale bytes.
 */
export async function readBuiltInSkillsBundleVersion(bundledRoot: string): Promise<number> {
  const recordsRoot = path.join(bundledRoot, BUILT_IN_SKILLS_VERSION_RECORDS_DIRECTORY);
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(recordsRoot, { withFileTypes: true });
  } catch (error) {
    throw new Error(
      `built-in Skill version records are missing at ${recordsRoot}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const records = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md')).length;
  if (records < 1) {
    throw new Error(`built-in Skill version records are empty at ${recordsRoot}`);
  }
  return BUILT_IN_SKILLS_BUNDLE_VERSION_BASE + records;
}

/**
 * Materialize Cindy-owned Skill bytes, keep every managed Agent projection on
 * the stable active path, then publish the whole bundle through one pointer.
 * The immutable old bundle remains available throughout the transaction.
 */
async function executePrepareBuiltInSkills(
  options: PrepareBuiltInSkillsOptions,
): Promise<PrepareBuiltInSkillsResult> {
  const root = options.appDataDir
    ? sharedBuiltInSkillsRoot(options.appDataDir)
    : builtInSkillsRoot(options.userDataDir);
  const warnings: string[] = [];
  const persistentWarnings: string[] = [];
  let changed = false;
  let projectionSafe = false;
  const bundleVersion = options.bundleVersion ?? await readBuiltInSkillsBundleVersion(options.bundledRoot);
  if (!Number.isSafeInteger(bundleVersion) || bundleVersion < 1) {
    throw new Error(`invalid built-in Skill bundle version: ${bundleVersion}`);
  }
  const mutate = options.withSharedMutation ?? withSkillMutation;
  const locked = await mutate(BUILT_IN_SKILL_NAMES, async () => {
    await fsp.mkdir(root, { recursive: true });
    const homeDir = options.homeDir ?? os.homedir();
    const stableDescriptors = stableBuiltInSkillDescriptors(root, options.userDataDir);
    // Preparation needs destinations even before a trusted bundle exists.
    // Keep these private; public readers receive only verified descriptors.
    let descriptors = builtInSkillDescriptorsAtRoot(activeBuiltInSkillsRoot(root), options.userDataDir);
    let manifest: MaterializationManifest;
    try {
      manifest = await readManifest(root);
      if (isEmptyManifest(manifest)) {
        // Establish a durable pre-publication pointer on first install. If the
        // process exits after publishing version bytes but before activating
        // them, the next launch can safely ignore that orphan and retry.
        await writeManifest(root, manifest);
      }
    } catch (error) {
      warnings.push(
        `kept existing built-in Skills because their manifest is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return true;
    }
    if (isEmptyManifest(manifest)) {
      try {
        changed = await removeActiveBundlePointer(root) || changed;
      } catch (error) {
        warnings.push(
          `kept the empty built-in Skill manifest because its active pointer could not be cleared: ${error instanceof Error ? error.message : String(error)}`,
        );
        return true;
      }
      descriptors = stableDescriptors;
      const recovered = await removeInactiveBuiltInProjections(root, descriptors, homeDir, []);
      warnings.push(...recovered.warnings);
      if (!recovered.complete) {
        warnings.push('kept the empty built-in Skill manifest because unpublished Agent projections could not be removed');
        return true;
      }
    }
    let committedBundleVerified = manifest.schemaVersion === 2;
    if (manifest.schemaVersion === 3) {
      const committedBundle = manifest.activeBundle!;
      const committedDescriptors = committedSkillDescriptors(builtInSkillDescriptorsAtRoot(
        activeBundleTarget(root, committedBundle),
        options.userDataDir,
      ), manifest);
      const committedFingerprints = await readSkillFingerprints(committedDescriptors);
      committedBundleVerified = committedDescriptors.every(descriptor =>
        committedFingerprints.get(descriptor.name) === manifest.fingerprints[descriptor.name]);
      if (committedBundleVerified) {
        try {
          changed = await switchActiveBundle(
            root,
            committedBundle,
            options.replaceDirectoryEntryAtomically,
          ) || changed;
        } catch (error) {
          warnings.push(
            `could not recover the committed built-in Skill bundle: ${error instanceof Error ? error.message : String(error)}`,
          );
          return true;
        }
      } else {
        warnings.push('the committed built-in Skill bundle does not match its recorded fingerprints');
      }
      descriptors = stableDescriptors;
    }
    // Re-read after pointer recovery: committed bytes and the active projection
    // are separate facts, even when they normally resolve to the same directory.
    const installedFingerprints = await readSkillFingerprints(descriptors);
    const existingDescriptors = committedSkillDescriptors(descriptors, manifest);
    projectionSafe = !isEmptyManifest(manifest) && committedBundleVerified && existingDescriptors.every((descriptor) => (
      typeof manifest.fingerprints[descriptor.name] === 'string'
      && installedFingerprints.get(descriptor.name) === manifest.fingerprints[descriptor.name]
    ));

    if (!projectionSafe && !isEmptyManifest(manifest)) {
      const recovered = await removeInactiveBuiltInProjections(
        root,
        descriptors,
        homeDir,
        [],
      );
      warnings.push(...recovered.warnings);
      if (!recovered.complete) {
        warnings.push('kept the active built-in Skill manifest because inactive Agent projections could not be removed');
        return true;
      }
    }

    // The manifest is the authority after a crash. Repair its projections
    // before attempting another activation so an interrupted prior run cannot
    // leak a newer unpublished bundle into an Agent runtime.
    if (projectionSafe) {
      const activeProjection = await projectBuiltInSkillLinksUnlocked(options, existingDescriptors);
      changed = activeProjection.changed || changed;
      warnings.push(...activeProjection.warnings);
      if (!activeProjection.complete) {
        projectionSafe = false;
        warnings.push('kept the active built-in Skill bundle because its Agent projections could not be verified');
        return true;
      }
    }
    const newerBundleIsInstalled = manifest.bundleVersion > bundleVersion;
    if (newerBundleIsInstalled) {
      const warning =
        `kept built-in Skill bundle ${manifest.bundleVersion}; this build only carries older bundle ${bundleVersion}`;
      warnings.push(warning);
      // Only treat the kept newer bundle as stable state when its projections were verified.
      if (projectionSafe) persistentWarnings.push(warning);
      return true;
    }

    const plans: Array<{
      descriptor: BuiltInSkillDescriptor;
      source: string;
      fingerprint: string;
      installedFingerprint: string | null;
    }> = [];
    // Only source reads overlap. Drain every lane and preserve descriptor order
    // before any materialization or publication, including when a read fails.
    for (let offset = 0; offset < descriptors.length; offset += 4) {
      const outcomes = await Promise.all(descriptors.slice(offset, offset + 4).map(async (descriptor): Promise<
        { plan: (typeof plans)[number] } | { warning: string }
      > => {
        const source = path.join(options.bundledRoot, descriptor.name);
        try {
          if (!(await fsp.stat(path.join(source, 'SKILL.md')).catch(() => null))?.isFile()) {
            throw new Error(`bundled Skill is missing SKILL.md: ${source}`);
          }
          const fingerprint = await hashDirectory(source);
          const installedFingerprint = installedFingerprints.get(descriptor.name) ?? null;
          const recordedFingerprint = manifest.fingerprints[descriptor.name];
          const sameVersionConflict =
            manifest.bundleVersion === bundleVersion &&
            recordedFingerprint !== undefined &&
            recordedFingerprint !== fingerprint;
          if (sameVersionConflict) {
            return { warning:
              `kept built-in Skill ${descriptor.name} because bundle version ${bundleVersion} was reused for different bytes`,
            };
          }
          return { plan: { descriptor, source, fingerprint, installedFingerprint } };
        } catch (error) {
          return { warning:
            `could not materialize built-in Skill ${descriptor.name}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }));
      for (const outcome of outcomes) {
        if ('plan' in outcome) plans.push(outcome.plan);
        else warnings.push(outcome.warning);
      }
    }

    if (plans.length !== descriptors.length) return true;

    const fingerprints = Object.fromEntries(
      plans.map(({ descriptor, fingerprint }) => [descriptor.name, fingerprint]),
    );
    const materializationNeeded =
      manifest.schemaVersion !== 3 ||
      manifest.bundleVersion !== bundleVersion ||
      plans.some(
        ({ descriptor, fingerprint, installedFingerprint }) =>
          manifest.fingerprints[descriptor.name] !== fingerprint ||
          installedFingerprint !== fingerprint,
      );
    if (!materializationNeeded) return true;

    const activeBundle = materializedBundleName(bundleVersion, fingerprints);
    const versionsRoot = path.join(root, VERSIONS_DIRECTORY);
    const pending = path.join(versionsRoot, `.${activeBundle}.pending`);
    const published = path.join(versionsRoot, activeBundle);
    const nextManifest: PublishedMaterializationManifest = {
      schemaVersion: 3,
      bundleVersion,
      fingerprints,
      activeBundle,
    };
    let publishedDirectory = false;
    let manifestAdvanced = false;
    let projectionSnapshots: BuiltInProjectionSnapshot[] = [];
    try {
      await fsp.mkdir(versionsRoot, { recursive: true });
      await fsp.mkdir(pending, { recursive: true });
      for (const { descriptor, source, fingerprint } of plans) {
        await materializeSkill(source, path.join(pending, descriptor.name), fingerprint);
      }
      // Every managed projection permanently targets .active/<skill>. Preparing
      // those links cannot split the live bundle because .active still resolves
      // to the previous version. The final pointer replacement publishes every
      // Skill to every managed Agent together.
      await fsp.rename(pending, published);
      publishedDirectory = true;
      projectionSnapshots = await captureBuiltInProjectionState(stableDescriptors, homeDir);
      const candidateProjection = await projectBuiltInSkillLinksUnlocked(
        options,
        stableDescriptors,
      );
      warnings.push(...candidateProjection.warnings);
      if (!candidateProjection.complete) {
        throw new Error('not every Agent projection accepted the prepared bundle');
      }
      await writeManifest(root, nextManifest);
      manifestAdvanced = true;
      await switchActiveBundle(root, activeBundle, options.replaceDirectoryEntryAtomically);
      changed = true;
      projectionSafe = true;
    } catch (error) {
      await fsp.rm(pending, { recursive: true, force: true }).catch(() => undefined);
      let manifestRestored = true;
      if (manifestAdvanced) {
        try {
          await writeManifest(root, manifest);
          if (manifest.schemaVersion === 3) {
            await switchActiveBundle(
              root,
              manifest.activeBundle!,
              options.replaceDirectoryEntryAtomically,
            );
          } else {
            await removeActiveBundlePointer(root);
          }
        } catch (restoreError) {
          manifestRestored = false;
          warnings.push(
            `could not restore the previous built-in Skill manifest: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
          );
        }
      }
      const restored = manifestRestored && projectionSnapshots.length > 0
        ? await restoreBuiltInProjectionState(projectionSnapshots)
        : { complete: manifestRestored, warnings: [] };
      warnings.push(...restored.warnings);
      if (!restored.complete) projectionSafe = false;
      if (publishedDirectory && restored.complete) {
        await fsp.rm(published, { recursive: true, force: true }).catch(() => undefined);
      }
      warnings.push(
        `could not activate built-in Skill bundle: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return true;
  }, { waitMs: BUILT_IN_SKILL_MUTATION_WAIT_MS });
  if (locked === undefined) {
    warnings.push('could not prepare built-in Skills because another Skill mutation is in progress');
  }

  return {
    descriptors: projectionSafe ? builtInSkillDescriptors(options.userDataDir, options.appDataDir) : [],
    projectionSafe,
    changed,
    warnings,
    persistentWarnings,
  };
}

export function prepareBuiltInSkills(options: PrepareBuiltInSkillsOptions): Promise<PrepareBuiltInSkillsResult> {
  return observeEngineSpan('skill.prepare', 'D12', 'skill.built-in-prepare', async () => {
    const result = await executePrepareBuiltInSkills(options);
    observeEngineEvent('skill.prepare.result', 'D12', 'skill.built-in-prepare', {
      changed: result.changed, projectionSafe: result.projectionSafe,
      preparationCondition: result.changed ? 'materialized-or-repaired' : 'verified-existing', osCacheState: 'unknown',
    });
    return result;
  });
}
