import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

import { authorDeclaredNamespaceReason, compareCindyVersions } from '@cindy/plugin-protocol';
import {
  GHOST_MANIFEST_FILE,
  ghostIconMimeType,
  isValidGhostId,
  validateGhostManifest,
  type GhostManifest,
} from '../../shared/ghost.js';
import { PLUGIN_ROOT_INSTALL_ROOT } from '../../shared/pluginIdentity.js';
import {
  classifyGhostDirEntry,
  classifyGhostDirEntrySync,
  collectGhostContentFiles,
  hashGhostContentFiles,
  resolveGhostContentPathSync,
} from './ghostContentTree.js';
import { validateGhostLocaleResourcesInDirectory } from './ghostLocaleFiles.js';
import {
  CINDY_OFFICIAL_GHOST_TRUST,
  hasCindyOfficialTrustMetadata,
} from './GhostManager.js';
import { withGhostInstallLock } from './ghostInstallLock.js';

export const PROVISIONING_STATE_FILE = '.builtin-provisioning.json';
export const PROVISIONING_CONFIG_FILE = 'provisioning.json';

export interface BuiltinProvisionerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface BuiltinStoreInstallFact {
  version: string;
  ownsInstalledBytes: boolean;
  preserveInstance?: boolean;
}

export interface ProvisionIdentity {
  userId: string;
  email: string | null;
}

export type AudienceRule =
  | 'all'
  | {
      userIds?: string[];
      emails?: string[];
    };

export type GhostSeedTier = 'builtin' | 'enterprise';

interface SeedConfigEntry {
  audience: AudienceRule;
  tier: GhostSeedTier;
}

export interface ProvisionDeps {
  onlyId?: string;
  assertCurrent?: () => void;
  seedRootDirs: string[];
  repoRootDir: string;
  identity?: ProvisionIdentity | null;
  beforeRemove?: (id: string, installedRelId: string) => void | Promise<void>;
  beforeReplace?: (id: string, installedRelId: string) => void | Promise<void>;
  publishSeed?: (
    id: string,
    seedDir: string,
    options: {
      disabled: boolean;
      installedRelId: string;
      trust?: typeof CINDY_OFFICIAL_GHOST_TRUST;
    },
  ) => void | Promise<void>;
  onApplyStart?: () => void;
  storeInstall?: (id: string, installedDir: string, seedDir?: string) =>
    BuiltinStoreInstallFact | null | Promise<BuiltinStoreInstallFact | null>;
  log?: BuiltinProvisionerLogger;
}

export interface ProvisionOutcome {
  approved: GhostManifest[];
  approvedSourceDirs: Record<string, string>;
  approvedInstallRelIds: Record<string, string>;
  installed: GhostManifest[];
  updated: GhostManifest[];
  removed: string[];
  skipped: string[];
  retryPending?: boolean;
}

function isRetryableProvisioningError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('non-regular') || message.includes(' rejects link')) return false;
  return true;
}

interface ProvisioningState {
  removed: string[];
  seeded: string[];
}

interface ProvisioningStateRead {
  state: ProvisioningState;
  readable: boolean;
}

type RealDirectoryPathState = 'ok' | 'absent-or-not-dir' | 'transient-error';

function classifyRealDirectoryPath(
  absPath: string,
  allowMissingLeaf = false,
): RealDirectoryPathState {
  const resolved = path.resolve(absPath);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  const segments = path.relative(parsed.root, resolved).split(path.sep).filter(Boolean);
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (allowMissingLeaf && index === segments.length - 1 && code === 'ENOENT') {
        return 'ok';
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return 'absent-or-not-dir';
      }
      return 'transient-error';
    }
    if (stat.isSymbolicLink()) {
      if (!isExternalTempAncestor(current, resolved)) return 'absent-or-not-dir';
      try {
        if (!fs.statSync(current).isDirectory()) return 'absent-or-not-dir';
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent-or-not-dir' : 'transient-error';
      }
      continue;
    }
    if (!stat.isDirectory()) return 'absent-or-not-dir';
  }
  return 'ok';
}

function isRealDirectoryPath(absPath: string, allowMissingLeaf = false): boolean {
  return classifyRealDirectoryPath(absPath, allowMissingLeaf) === 'ok';
}

function isExternalTempAncestor(segment: string, target: string): boolean {
  const tempRoot = path.resolve(os.tmpdir());
  const targetRel = path.relative(tempRoot, target);
  if (targetRel.startsWith(`..${path.sep}`) || path.isAbsolute(targetRel)) return false;
  try {
    const realSegment = fs.realpathSync.native(segment);
    const realTempRoot = fs.realpathSync.native(tempRoot);
    const tempRel = path.relative(realSegment, realTempRoot);
    return tempRel !== '' && !tempRel.startsWith(`..${path.sep}`) && !path.isAbsolute(tempRel);
  } catch {
    return false;
  }
}

export function resolveBuiltinInstalledDir(repoRootDir: string, id: string): string | null {
  for (const dir of [path.join(repoRootDir, ...PLUGIN_ROOT_INSTALL_ROOT.split('/'), id), path.join(repoRootDir, id)]) {
    if (!isRealDirectoryPath(dir)) continue;
    try {
      if (classifyGhostDirEntrySync(path.join(dir, GHOST_MANIFEST_FILE)) === 'file') return dir;
    } catch {
    }
  }
  return null;
}

export function seedIsNewerThanStore(seedVersion: string, storeVersion: string): boolean {
  return compareCindyVersions(seedVersion, storeVersion) === 1;
}

export function readBuiltinSeedVersion(seedRootDirs: string[], id: string): string | null {
  for (const root of seedRootDirs) {
    if (!listSeedIdsInRoot(root).includes(id)) continue;
    return readSeedManifest(path.join(root, id), id)?.version ?? null;
  }
  return null;
}

export function isTrustedBuiltinSeedSource(
  seedRootDirs: string[],
  id: string,
  sourceDir: string,
): boolean {
  if (!isValidGhostId(id)) return false;
  const resolvedSource = path.resolve(sourceDir);
  return seedRootDirs.some((root) => {
    const resolvedRoot = path.resolve(root);
    const expectedSource = path.join(resolvedRoot, id);
    return (
      resolvedSource === expectedSource &&
      isRealDirectoryPath(resolvedRoot) &&
      isRealDirectoryPath(expectedSource)
    );
  });
}

export function listBuiltinSeedIds(seedRootDirs: string[]): string[] {
  const ids = new Set<string>();
  for (const root of seedRootDirs) {
    for (const id of listSeedIdsInRoot(root)) ids.add(id);
  }
  return [...ids].sort();
}

export interface TrustedBundledIdMatcher {
  isTrusted(id: string): boolean;
  createScanMatcher(): (id: string) => boolean;
}

export function createTrustedBundledIdMatcher(options: {
  getSeedRootDirs: () => string[];
  isPackaged: () => boolean;
  listIds?: (seedRootDirs: string[]) => string[];
  getListIds?: () => (seedRootDirs: string[]) => string[];
}): TrustedBundledIdMatcher {
  let packagedCache: { key: string; ids: ReadonlySet<string> } | null = null;
  const resolveListIds = (): ((seedRootDirs: string[]) => string[]) =>
    options.getListIds?.() ?? options.listIds ?? listBuiltinSeedIds;

  const packagedSet = (): ReadonlySet<string> => {
    const roots = options.getSeedRootDirs();
    const key = roots.join('\0');
    if (packagedCache && packagedCache.key === key) {
      return packagedCache.ids;
    }
    const listIds = resolveListIds();
    if (listIds === listBuiltinSeedIds) {
      const scanned = scanBuiltinSeedIds(roots);
      if (scanned.complete) {
        packagedCache = { key, ids: scanned.ids };
      }
      return scanned.ids;
    }
    const ids = new Set(listIds(roots));
    packagedCache = { key, ids };
    return ids;
  };

  return {
    isTrusted(id: string): boolean {
      if (!isValidGhostId(id)) return false;
      if (options.isPackaged()) {
        return packagedSet().has(id);
      }
      return resolveListIds()(options.getSeedRootDirs()).includes(id);
    },
    createScanMatcher(): (id: string) => boolean {
      if (options.isPackaged()) {
        return (id: string) => isValidGhostId(id) && packagedSet().has(id);
      }
      let scanIds: ReadonlySet<string> | null = null;
      return (id: string) => {
        if (!isValidGhostId(id)) return false;
        scanIds ??= new Set(resolveListIds()(options.getSeedRootDirs()));
        return scanIds.has(id);
      };
    },
  };
}

export function listEligibleBuiltinCommands(
  seedRootDirs: string[],
  identity: ProvisionIdentity | null,
  excludedIds: ReadonlySet<string> = new Set(),
  log?: BuiltinProvisionerLogger,
): string[] {
  const commands = new Set<string>();
  const seen = new Set<string>();
  for (const root of seedRootDirs) {
    const ids = listSeedIdsInRoot(root);
    if (ids.length === 0) continue;
    const config = readProvisioningConfig(root, log);
    if (config === null) continue;
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (excludedIds.has(id) || !matchesAudience(config.get(id)?.audience, identity)) continue;
      const manifest = readSeedManifest(path.join(root, id), id, log);
      const command = manifest?.command?.toLowerCase();
      if (command) commands.add(command);
    }
  }
  return [...commands].sort();
}

function scanBuiltinSeedIds(seedRootDirs: string[]): { ids: ReadonlySet<string>; complete: boolean } {
  const ids = new Set<string>();
  let complete = true;
  for (const root of seedRootDirs) {
    const scanned = scanSeedIdsInRoot(root);
    if (!scanned.complete) complete = false;
    for (const id of scanned.ids) ids.add(id);
  }
  return { ids, complete };
}

function scanSeedIdsInRoot(seedRootDir: string): { ids: string[]; complete: boolean } {
  const dirState = classifyRealDirectoryPath(seedRootDir);
  if (dirState === 'transient-error') return { ids: [], complete: false };
  if (dirState !== 'ok') return { ids: [], complete: true };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(seedRootDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ids: [], complete: code === 'ENOENT' || code === 'ENOTDIR' };
  }
  return {
    ids: entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort(),
    complete: true,
  };
}

function listSeedIdsInRoot(seedRootDir: string): string[] {
  return scanSeedIdsInRoot(seedRootDir).ids;
}

export function readBuiltinSeededIds(repoRootDir: string): string[] {
  const result = readState(repoRootDir);
  if (!result.readable) {
    throw new Error('builtin provisioning state is unreadable');
  }
  return result.state.seeded;
}

export function readBuiltinTombstones(repoRootDir: string): string[] {
  const result = readState(repoRootDir);
  if (!result.readable) {
    throw new Error('builtin provisioning state is unreadable');
  }
  return result.state.removed;
}

export function recordBuiltinTombstone(
  repoRootDir: string,
  id: string,
  log?: BuiltinProvisionerLogger,
): void {
  if (!isValidGhostId(id)) throw new Error('invalid builtin tombstone id');
  const result = readState(repoRootDir, log);
  if (!result.readable) throw new Error('builtin provisioning state is unreadable');
  const state = result.state;
  if (state.removed.includes(id) && !state.seeded.includes(id)) return;
  if (!writeState(
    repoRootDir,
    {
      removed: state.removed.includes(id) ? state.removed : [...state.removed, id],
      seeded: state.seeded.filter((v) => v !== id),
    },
    log,
  )) {
    throw new Error('builtin provisioning state write failed');
  }
}

export function clearBuiltinTombstone(
  repoRootDir: string,
  id: string,
  log?: BuiltinProvisionerLogger,
): void {
  if (!isValidGhostId(id)) throw new Error('invalid builtin tombstone id');
  const result = readState(repoRootDir, log);
  if (!result.readable) throw new Error('builtin provisioning state is unreadable');
  const state = result.state;
  if (!state.removed.includes(id)) return;
  if (!writeState(repoRootDir, { ...state, removed: state.removed.filter((v) => v !== id) }, log)) {
    throw new Error('builtin provisioning state write failed');
  }
}

export function renameBuiltinTombstone(
  repoRootDir: string,
  fromId: string,
  toId: string,
  log?: BuiltinProvisionerLogger,
): boolean {
  if (!isValidGhostId(fromId) || !isValidGhostId(toId)) {
    throw new Error('invalid builtin tombstone rename');
  }
  const result = readState(repoRootDir, log);
  if (!result.readable) throw new Error('builtin provisioning state is unreadable');
  const state = result.state;
  if (!state.removed.includes(fromId)) return false;
  const removed = state.removed.filter((id) => id !== fromId && id !== toId);
  removed.push(toId);
  if (
    !writeState(
      repoRootDir,
      {
        removed,
        seeded: state.seeded.filter((id) => id !== toId),
      },
      log,
    )
  ) {
    throw new Error('builtin provisioning state write failed');
  }
  return true;
}

function readState(repoRootDir: string, log?: BuiltinProvisionerLogger): ProvisioningStateRead {
  const empty: ProvisioningStateRead = {
    state: { removed: [], seeded: [] },
    readable: true,
  };
  const file = path.join(repoRootDir, PROVISIONING_STATE_FILE);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      log?.warn('builtin provisioning state is not a regular file', { file });
      return { ...empty, readable: false };
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      log?.warn('builtin provisioning state is invalid', { file });
      return { ...empty, readable: false };
    }
    const obj = raw as { removed?: unknown; seeded?: unknown };
    if (
      (obj.removed !== undefined && !Array.isArray(obj.removed)) ||
      (obj.seeded !== undefined && !Array.isArray(obj.seeded))
    ) {
      log?.warn('builtin provisioning state has invalid fields', { file });
      return { ...empty, readable: false };
    }
    const removed = Array.isArray(obj.removed)
      ? obj.removed.filter((v): v is string => typeof v === 'string')
      : [];
    const seeded = Array.isArray(obj.seeded)
      ? obj.seeded.filter((v): v is string => typeof v === 'string')
      : [];
    if (
      (Array.isArray(obj.removed) && removed.length !== obj.removed.length) ||
      (Array.isArray(obj.seeded) && seeded.length !== obj.seeded.length) ||
      removed.some((id) => !isValidGhostId(id)) ||
      seeded.some((id) => !isValidGhostId(id))
    ) {
      log?.warn('builtin provisioning state contains invalid ghost id', { file });
      return { ...empty, readable: false };
    }
    return {
      state: { removed, seeded },
      readable: true,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    log?.warn('builtin provisioning state unreadable', {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...empty, readable: false };
  }
}

function writeState(
  repoRootDir: string,
  state: ProvisioningState,
  log?: BuiltinProvisionerLogger,
): boolean {
  const file = path.join(repoRootDir, PROVISIONING_STATE_FILE);
  const temp = path.join(
    repoRootDir,
    `.${PROVISIONING_STATE_FILE}.tmp-${crypto.randomBytes(8).toString('hex')}`,
  );
  try {
    if (!isRealDirectoryPath(repoRootDir, true)) {
      throw new Error('builtin provisioning repo root is not a real directory');
    }
    fs.mkdirSync(repoRootDir, { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
    const tempStat = fs.lstatSync(temp);
    if (!tempStat.isFile() || tempStat.isSymbolicLink()) {
      throw new Error('builtin provisioning temporary state is not a regular file');
    }
    fs.renameSync(temp, file);
    return true;
  } catch (err) {
    log?.warn('builtin provisioning state write failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    try {
      fs.rmSync(temp, { force: true });
    } catch {
    }
    return false;
  }
}

export function matchesAudience(
  rule: AudienceRule | undefined,
  identity: ProvisionIdentity | null,
): boolean {
  if (rule === undefined || rule === 'all') return true;
  if (typeof rule !== 'object' || rule === null) return false;
  if (identity === null) return false;
  if (Array.isArray(rule.userIds) && rule.userIds.includes(identity.userId)) return true;
  if (Array.isArray(rule.emails) && identity.email !== null) {
    const emailFold = identity.email.toLowerCase();
    if (rule.emails.some((e) => typeof e === 'string' && e.toLowerCase() === emailFold))
      return true;
  }
  return false;
}

function readProvisioningConfig(
  seedRootDir: string,
  log?: BuiltinProvisionerLogger,
): Map<string, SeedConfigEntry> | null {
  const file = path.join(seedRootDir, PROVISIONING_CONFIG_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    log?.warn('builtin provisioning config unreadable', {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== 'object' || raw === null) throw new Error('config root must be an object');
    const ghosts = (raw as { ghosts?: unknown }).ghosts;
    if (ghosts === undefined) return new Map();
    if (typeof ghosts !== 'object' || ghosts === null)
      throw new Error('"ghosts" must be an object');
    const map = new Map<string, SeedConfigEntry>();
    for (const [id, entry] of Object.entries(ghosts as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null)
        throw new Error(`ghosts["${id}"] must be an object`);
      const audience = (entry as { audience?: unknown }).audience;
      const tier = (entry as { tier?: unknown }).tier;
      if (tier !== undefined && tier !== 'builtin' && tier !== 'enterprise') {
        throw new Error(`ghosts["${id}"].tier must be 'builtin' or 'enterprise'`);
      }
      map.set(id, {
        audience: audience === undefined ? 'all' : (audience as AudienceRule),
        tier: tier === 'enterprise' ? 'enterprise' : 'builtin',
      });
    }
    return map;
  } catch (err) {
    log?.warn('builtin provisioning config invalid, skipping this seed root this round', {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function provisionBuiltinGhosts(deps: ProvisionDeps): Promise<ProvisionOutcome> {
  const { seedRootDirs, repoRootDir, log } = deps;
  const identity = deps.identity ?? null;
  const outcome: ProvisionOutcome = {
    approved: [],
    approvedSourceDirs: {},
    approvedInstallRelIds: {},
    installed: [],
    updated: [],
    removed: [],
    skipped: [],
  };

  const rootStates = seedRootDirs.map((root) => {
    const ids = listSeedIdsInRoot(root);
    return {
      root,
      ids,
      config:
        ids.length === 0 ? new Map<string, SeedConfigEntry>() : readProvisioningConfig(root, log),
    };
  });
  const allSeedIds = new Set(rootStates.flatMap((s) => s.ids));
  if (allSeedIds.size === 0) return outcome;
  const hasEmptyRoot = rootStates.some((s) => s.ids.length === 0);

  if (!isRealDirectoryPath(repoRootDir, true)) {
    log?.warn('builtin provisioning skipped: repo root is not a real directory', {
      repoRootDir,
    });
    outcome.skipped.push(...allSeedIds);
    outcome.retryPending = true;
    return outcome;
  }
  const stateResult = readState(repoRootDir, log);
  if (!stateResult.readable) {
    outcome.skipped.push(...allSeedIds);
    outcome.retryPending = true;
    return outcome;
  }
  const state = stateResult.state;
  const tombstones = new Set(state.removed);
  const seeded = new Set(state.seeded);
  const seededBefore = new Set(seeded);

  let applyStarted = false;
  const markApplyStart = (): void => {
    if (applyStarted) return;
    applyStarted = true;
    deps.onApplyStart?.();
  };

  const processed = new Set<string>();
  for (const { root, ids, config } of rootStates) {
    if (config === null) {
      outcome.skipped.push(...ids);
      continue;
    }
    for (const id of ids) {
      if (deps.onlyId && deps.onlyId !== id) continue;
      const ownedBeforeAttempt = seeded.has(id);
      let ownershipClaimPersisted = false;
      if (processed.has(id)) {
        log?.warn('builtin seed skipped: duplicate id across seed roots', { id, root });
        outcome.skipped.push(id);
        continue;
      }
      processed.add(id);
      const seedDir = path.join(root, id);
      try {
        const manifest = readSeedManifest(seedDir, id, log);
        if (!manifest) {
          outcome.skipped.push(id);
          continue;
        }

        if (tombstones.has(id)) {
          seeded.delete(id);
          outcome.skipped.push(id);
          continue;
        }

        await withGhostInstallLock(id, async () => {
          const existingDir = resolveBuiltinInstalledDir(repoRootDir, id);
          const installedDir = existingDir ?? path.join(repoRootDir, id);
          const installedRelId = path.relative(repoRootDir, installedDir).split(path.sep).join('/');
          const installedExists = existingDir !== null;
          const store = existingDir ? (await deps.storeInstall?.(id, existingDir, seedDir) ?? null) : null;

          if (!matchesAudience(config.get(id)?.audience, identity)) {
            if (store) {
              if (store.ownsInstalledBytes) seeded.delete(id);
              outcome.skipped.push(id);
            } else if (seeded.has(id) && installedExists) {
              markApplyStart();
              await deps.beforeRemove?.(id, installedRelId);
              deps.assertCurrent?.();
              await fs.promises.rm(installedDir, { recursive: true, force: true });
              seeded.delete(id);
              outcome.removed.push(id);
              log?.info('builtin ghost removed: audience no longer matches', { id });
            } else {
              outcome.skipped.push(id);
            }
            return;
          }

          if (store && (store.preserveInstance || !seedIsNewerThanStore(manifest.version, store.version))) {
            if (store.ownsInstalledBytes) seeded.delete(id);
            outcome.skipped.push(id);
            log?.info('builtin seed yields to the store install', {
              id,
              seedVersion: manifest.version,
              storeVersion: store.version,
            });
            return;
          }

          const seedFingerprint = await fingerprintDirContent(seedDir);
          if (seedFingerprint.hasNonRegularEntry) {
            throw new Error('builtin seed contains a link or non-regular entry');
          }

          const trust = id === 'cindy-github' ? CINDY_OFFICIAL_GHOST_TRUST : undefined;
          if (installedExists) {
            const installedFingerprint = await fingerprintDirContent(installedDir);
            const contentMatches =
              !installedFingerprint.hasNonRegularEntry &&
              seedFingerprint.hash === installedFingerprint.hash;
            const trustNeedsRepair = trust !== undefined && !hasCindyOfficialTrustMetadata(installedDir);
            if (contentMatches && !trustNeedsRepair) {
              outcome.approved.push(manifest);
              outcome.approvedSourceDirs[id] = seedDir;
              outcome.approvedInstallRelIds[id] = installedRelId;
              outcome.skipped.push(id);
              return;
            }

            const wasDisabled = (() => {
              try {
                return classifyGhostDirEntrySync(path.join(installedDir, '.disabled')) === 'file';
              } catch {
                return false;
              }
            })();
            markApplyStart();
            seeded.add(id);
            deps.assertCurrent?.();
            if (!writeState(repoRootDir, { removed: [...tombstones], seeded: [...seeded].sort() }, log)) {
              seeded.delete(id);
              throw new Error('builtin seeded ledger could not be persisted before replacement');
            }
            ownershipClaimPersisted = true;
            if (!contentMatches) await deps.beforeReplace?.(id, installedRelId);
            const options = {
              disabled: wasDisabled,
              installedRelId,
              ...(trust ? { trust } : {}),
            };
            if (deps.publishSeed) await deps.publishSeed(id, seedDir, options);
            else await swapInSeed(seedDir, installedDir, repoRootDir, id, options);
            outcome.approved.push(manifest);
            outcome.approvedSourceDirs[id] = seedDir;
            outcome.approvedInstallRelIds[id] = installedRelId;
            if (contentMatches) {
              outcome.skipped.push(id);
            } else {
              outcome.updated.push(manifest);
              log?.info('builtin ghost updated to bundled content', { id, version: manifest.version });
            }
            return;
          }

          markApplyStart();
          seeded.add(id);
          deps.assertCurrent?.();
          if (!writeState(repoRootDir, { removed: [...tombstones], seeded: [...seeded].sort() }, log)) {
            seeded.delete(id);
            throw new Error('builtin seeded ledger could not be persisted before install');
          }
          ownershipClaimPersisted = true;
          const options = {
            disabled: false,
            installedRelId,
            ...(trust ? { trust } : {}),
          };
          if (deps.publishSeed) await deps.publishSeed(id, seedDir, options);
          else await swapInSeed(seedDir, installedDir, repoRootDir, id, options);
          outcome.approved.push(manifest);
          outcome.approvedSourceDirs[id] = seedDir;
          outcome.approvedInstallRelIds[id] = installedRelId;
          outcome.installed.push(manifest);
          log?.info('builtin ghost installed', { id, version: manifest.version });
        });
      } catch (err) {
        if (!ownedBeforeAttempt && !ownershipClaimPersisted) seeded.delete(id);
        outcome.skipped.push(id);
        if (isRetryableProvisioningError(err)) outcome.retryPending = true;
        log?.warn('builtin ghost provisioning failed', {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (hasEmptyRoot) {
    log?.info(
      'builtin ghost orphan recovery skipped: empty seed root (submodule not initialized?)',
      {
        emptyRoots: rootStates.filter((s) => s.ids.length === 0).map((s) => s.root),
      },
    );
  } else {
    for (const id of [...seeded]) {
      if (deps.onlyId && deps.onlyId !== id) continue;
      if (!isValidGhostId(id)) {
        log?.warn('builtin ghost orphan id is invalid; skipped', { id });
        continue;
      }
      if (allSeedIds.has(id)) continue;
      const installedDir = resolveBuiltinInstalledDir(repoRootDir, id);
      if (installedDir) {
        let store: BuiltinStoreInstallFact | null;
        try {
          store = await deps.storeInstall?.(id, installedDir) ?? null;
        } catch (err) {
          outcome.retryPending = true;
          log?.warn('builtin ghost orphan store lookup failed', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        if (store) {
          if (store.ownsInstalledBytes) seeded.delete(id);
          continue;
        }
        try {
          markApplyStart();
          await deps.beforeRemove?.(id, path.relative(repoRootDir, installedDir).split(path.sep).join('/'));
          deps.assertCurrent?.();
          await fs.promises.rm(installedDir, { recursive: true, force: true });
          outcome.removed.push(id);
          log?.info('builtin ghost removed: seed no longer bundled', { id });
        } catch (err) {
          outcome.retryPending = true;
          log?.warn('builtin ghost orphan removal failed', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }
      seeded.delete(id);
    }
  }

  if (!setsEqual(seeded, seededBefore)) {
    deps.assertCurrent?.();
    if (!writeState(repoRootDir, { removed: [...tombstones], seeded: [...seeded].sort() }, log)) {
      outcome.retryPending = true;
    }
  }
  return outcome;
}

export interface RestorableBuiltinGhost {
  id: string;
  name: string;
  description?: string;
  version: string;
  manifest: GhostManifest;
  tier: GhostSeedTier;
  iconDataUrl?: string;
}

const MAX_RESTORABLE_ICON_BYTES = 512 * 1024;

export function listRestorableBuiltinGhosts(deps: {
  seedRootDirs: string[];
  repoRootDir: string;
  identity?: ProvisionIdentity | null;
  log?: BuiltinProvisionerLogger;
}): RestorableBuiltinGhost[] {
  const tombstones = new Set(readBuiltinTombstones(deps.repoRootDir));
  if (tombstones.size === 0) return [];
  const identity = deps.identity ?? null;

  const result: RestorableBuiltinGhost[] = [];
  const seen = new Set<string>();
  for (const root of deps.seedRootDirs) {
    const ids = listSeedIdsInRoot(root);
    if (ids.length === 0) continue;
    const config = readProvisioningConfig(root, deps.log);
    if (config === null) continue;
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!tombstones.has(id)) continue;
      if (!matchesAudience(config.get(id)?.audience, identity)) continue;
      const seedDir = path.join(root, id);
      const manifest = readSeedManifest(seedDir, id, deps.log);
      if (!manifest) continue;
      const iconDataUrl = readSeedIconDataUrl(seedDir, manifest);
      result.push({
        id: manifest.id,
        name: manifest.name,
        ...(manifest.description !== undefined ? { description: manifest.description } : {}),
        version: manifest.version,
        manifest,
        tier: config.get(id)?.tier ?? 'builtin',
        ...(iconDataUrl !== null ? { iconDataUrl } : {}),
      });
    }
  }
  return result;
}

export function listEnterpriseSeedIds(
  seedRootDirs: string[],
  log?: BuiltinProvisionerLogger,
): string[] {
  const ids = new Set<string>();
  for (const root of seedRootDirs) {
    const rootIds = listSeedIdsInRoot(root);
    if (rootIds.length === 0) continue;
    const config = readProvisioningConfig(root, log);
    if (config === null) continue;
    for (const id of rootIds) {
      if (config.get(id)?.tier === 'enterprise') ids.add(id);
    }
  }
  return [...ids].sort();
}

function readSeedIconDataUrl(seedDir: string, manifest: GhostManifest): string | null {
  if (manifest.icon === undefined) return null;
  try {
    const iconPath = resolveGhostContentPathSync(seedDir, manifest.icon, {
      expect: 'file',
      label: 'builtin seed icon',
    });
    const stat = fs.lstatSync(iconPath);
    if (stat.size > MAX_RESTORABLE_ICON_BYTES) return null;
    const mime = ghostIconMimeType(manifest.icon);
    if (!mime) return null;
    return `data:${mime};base64,${fs.readFileSync(iconPath).toString('base64')}`;
  } catch {
    return null;
  }
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function readSeedManifest(
  seedDir: string,
  id: string,
  log?: BuiltinProvisionerLogger,
): GhostManifest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(seedDir, GHOST_MANIFEST_FILE), 'utf-8'));
  } catch (err) {
    log?.warn('builtin seed skipped: unreadable manifest', {
      seedDir,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  const reservedNamespace = authorDeclaredNamespaceReason(raw);
  if (reservedNamespace) {
    log?.warn('builtin seed skipped: invalid manifest', { seedDir, reason: reservedNamespace });
    return null;
  }
  const v = validateGhostManifest(raw);
  if (!v.ok) {
    log?.warn('builtin seed skipped: invalid manifest', { seedDir, reason: v.reason });
    return null;
  }
  if (v.manifest.id !== id) {
    log?.warn('builtin seed skipped: dir name != manifest id', {
      seedDir,
      manifestId: v.manifest.id,
    });
    return null;
  }
  const localeValidation = validateGhostLocaleResourcesInDirectory(seedDir, v.manifest);
  if (!localeValidation.ok) {
    log?.warn('builtin seed skipped: invalid locale resources', {
      seedDir,
      reason: localeValidation.reason,
    });
    return null;
  }
  return v.manifest;
}

export interface DirContentFingerprint {
  hash: string;
  hasNonRegularEntry: boolean;
}

export async function fingerprintDirContent(dir: string): Promise<DirContentFingerprint> {
  const tree = await collectGhostContentFiles(dir, {
    dotEntries: 'skip',
    nonRegular: 'flag',
    label: 'builtin seed content',
  });
  return {
    hash: await hashGhostContentFiles(dir, tree.files, tree.rootIdentity),
    hasNonRegularEntry: tree.hasNonRegularEntry,
  };
}

async function swapInSeed(
  seedDir: string,
  finalDir: string,
  repoRootDir: string,
  id: string,
  opts: { disabled: boolean; trust?: typeof CINDY_OFFICIAL_GHOST_TRUST },
): Promise<void> {
  const rand = crypto.randomBytes(4).toString('hex');
  const stagingDir = path.join(repoRootDir, `.cindy-provisioning-${id}-${rand}`);
  const backupDir = path.join(repoRootDir, `.cindy-provisioning-bak-${id}-${rand}`);

  try {
    await copyDirSkippingDotEntries(seedDir, stagingDir);
    if (opts.disabled) {
      await fs.promises.writeFile(path.join(stagingDir, '.disabled'), '');
    }
    if (opts.trust) {
      await fs.promises.writeFile(
        path.join(stagingDir, '.cindy-trust.json'),
        `${JSON.stringify(opts.trust, null, 2)}\n`,
      );
    }
  } catch (err) {
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const hadExisting = fs.existsSync(finalDir);
  if (hadExisting) {
    await fs.promises.rename(finalDir, backupDir);
  }
  try {
    await fs.promises.rename(stagingDir, finalDir);
  } catch (err) {
    if (hadExisting) await fs.promises.rename(backupDir, finalDir).catch(() => {});
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  if (hadExisting) {
    await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function copyDirSkippingDotEntries(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(to, { recursive: true });
  for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    const kind = await classifyGhostDirEntry(src);
    if (kind !== 'directory' && kind !== 'file') {
      throw new Error(
        `builtin seed rejects ${kind === 'link' ? 'link' : 'non-regular'} entry: ${src}`,
      );
    }
    if (entry.name.startsWith('.')) continue;
    if (kind === 'directory') {
      await copyDirSkippingDotEntries(src, dest);
    } else {
      await fs.promises.copyFile(src, dest);
    }
  }
}
