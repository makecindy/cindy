import fs from 'node:fs/promises';
import path from 'node:path';

import {
  isValidWorktreeSparseProfileId,
  type ListSparseProfilesResp,
  type WorktreeSparseProfileOption,
} from '../../shared/worktreeSparseProfile.js';
import { createLogger } from '../logger';
import { gitExec, GitExecError, type GitExecOpts } from './gitExec';

const log = createLogger('WorktreeSparseProfiles');

export const WORKTREE_PROFILES_CONFIG_REL_PATH = '.cindy/worktree-profiles.json';
export const WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY = 'cindy.worktreeSparseProfile';

const MAX_CONFIG_FILE_BYTES = 512 * 1024;
const MAX_PROFILES = 64;
const MAX_SPARSE_PATHS_PER_PROFILE = 512;
const MAX_SPARSE_PATH_LENGTH = 512;
const MAX_LFS_PATTERNS_PER_PROFILE = 128;
const MAX_LFS_PATTERN_LENGTH = 256;
const MAX_LABEL_LENGTH = 80;
const MAX_SUMMARY_LENGTH = 300;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export interface ResolvedWorktreeSparseProfile extends WorktreeSparseProfileOption {
  sparsePaths: string[];
  lfsInclude: string[];
  lfsExclude: string[];
}

export type SparseWorktreeCheckoutProfile = Pick<ResolvedWorktreeSparseProfile, 'id' | 'sparsePaths' | 'lfsInclude' | 'lfsExclude'> & { ignoreCase?: boolean };

interface LoadedSparseProfiles {
  profiles: ResolvedWorktreeSparseProfile[];
  byId: Map<string, ResolvedWorktreeSparseProfile>;
  defaultProfile?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPathInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function parseSafeRelativeFilePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SPARSE_PATH_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_RE.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return null;
  }
  return segments.join('/');
}

function normalizeSparseConePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (
    !trimmed
    || trimmed.length > MAX_SPARSE_PATH_LENGTH
    || CONTROL_CHAR_RE.test(trimmed)
    || trimmed.startsWith('-')
    || WINDOWS_DRIVE_RE.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (
      segment === ''
      || segment === '.'
      || segment === '..'
      || segment === '.git'
      || segment === '.cindy-worktrees'
    ) {
      return null;
    }
  }
  return segments.join('/');
}

function parseLfsPatternList(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_LFS_PATTERNS_PER_PROFILE) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (
      !trimmed
      || trimmed.length > MAX_LFS_PATTERN_LENGTH
      || CONTROL_CHAR_RE.test(trimmed)
      || trimmed.includes(',')
    ) {
      return null;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function parseProfileEntry(id: string, raw: unknown): ResolvedWorktreeSparseProfile | null {
  if (!isValidWorktreeSparseProfileId(id) || !isPlainObject(raw)) return null;
  if (raw.sparse_mode !== undefined && raw.sparse_mode !== 'cone') return null;

  const rawPaths = raw.sparse_paths;
  if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_SPARSE_PATHS_PER_PROFILE) {
    return null;
  }
  const sparsePaths: string[] = [];
  const seenPaths = new Set<string>();
  for (const item of rawPaths) {
    const normalized = normalizeSparseConePath(item);
    if (!normalized) return null;
    if (!seenPaths.has(normalized)) {
      seenPaths.add(normalized);
      sparsePaths.push(normalized);
    }
  }
  if (sparsePaths.length === 0) return null;

  const lfsInclude = parseLfsPatternList(raw.lfs_include);
  const lfsExclude = parseLfsPatternList(raw.lfs_exclude);
  if (!lfsInclude || !lfsExclude) return null;

  const rawLabel = typeof raw.label === 'string' ? raw.label.trim() : '';
  const label = rawLabel && !CONTROL_CHAR_RE.test(rawLabel)
    ? rawLabel.slice(0, MAX_LABEL_LENGTH)
    : undefined;
  const rawSummary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const summary = rawSummary && !CONTROL_CHAR_RE.test(rawSummary)
    ? rawSummary.slice(0, MAX_SUMMARY_LENGTH)
    : undefined;

  return {
    id,
    ...(label ? { label } : {}),
    ...(summary ? { summary } : {}),
    pathCount: sparsePaths.length,
    sparsePaths,
    lfsInclude,
    lfsExclude,
  };
}

export function isValidSparseWorktreeCheckoutProfile(value: unknown): value is SparseWorktreeCheckoutProfile {
  if (!isPlainObject(value) || typeof value.id !== 'string') return false;
  if (value.ignoreCase !== undefined && typeof value.ignoreCase !== 'boolean') return false;
  const parsed = parseProfileEntry(value.id, {
    sparse_paths: value.sparsePaths,
    lfs_include: value.lfsInclude,
    lfs_exclude: value.lfsExclude,
  });
  if (!parsed) return false;
  return (['sparsePaths', 'lfsInclude', 'lfsExclude'] as const).every((key) => {
    const stored = value[key];
    return Array.isArray(stored) && stored.length === parsed[key].length
      && parsed[key].every((entry, index) => stored[index] === entry);
  });
}

function parseConfigJsonObject(text: string, relPosixPath: string): Record<string, unknown> {
  const raw = JSON.parse(text) as unknown;
  if (!isPlainObject(raw)) {
    throw new Error(`Sparse profile config must be a JSON object: ${relPosixPath}`);
  }
  if (raw.schema_version !== undefined && raw.schema_version !== 1) {
    throw new Error(`Unsupported sparse profile config schema_version: ${String(raw.schema_version)}`);
  }
  return raw;
}

async function hasSparseCheckoutInfo(repoReal: string): Promise<boolean> {
  const dotGitPath = path.join(repoReal, '.git');
  let gitDir: string | null = null;
  try {
    const stat = await fs.lstat(dotGitPath);
    if (stat.isDirectory()) {
      gitDir = dotGitPath;
    } else if (stat.isFile() && stat.size <= 4096) {
      const content = await fs.readFile(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) {
        const rawTarget = match[1].trim();
        gitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(repoReal, rawTarget);
      }
    }
  } catch {
    return false;
  }
  if (!gitDir) return false;
  try {
    const infoStat = await fs.stat(path.join(gitDir, 'info', 'sparse-checkout'));
    return infoStat.isFile();
  } catch {
    return false;
  }
}

async function readJsonFromHeadBlob(
  repoReal: string,
  relPosixPath: string,
): Promise<Record<string, unknown> | null> {
  let lsOut: string;
  try {
    ({ stdout: lsOut } = await gitExec(
      ['ls-tree', '-z', 'HEAD', '--', relPosixPath],
      repoReal,
      { timeoutMs: 5_000, maxBuffer: 16 * 1024 },
    ));
  } catch {
    return null;
  }
  const entry = lsOut.split('\0')[0];
  if (!entry) return null;
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(entry);
  if (!match?.[2]) {
    throw new Error(`Sparse profile config in HEAD is not a regular blob: ${relPosixPath}`);
  }
  const oid = match[2];
  const { stdout: sizeOut } = await gitExec(
    ['cat-file', '-s', oid],
    repoReal,
    { timeoutMs: 5_000, maxBuffer: 1024 },
  );
  const size = Number(sizeOut.trim());
  if (!Number.isFinite(size) || size > MAX_CONFIG_FILE_BYTES) {
    throw new Error(`Sparse profile config exceeds size limit (${MAX_CONFIG_FILE_BYTES} bytes): ${relPosixPath}`);
  }
  const { stdout: blobText } = await gitExec(
    ['cat-file', 'blob', oid],
    repoReal,
    { timeoutMs: 5_000, maxBuffer: MAX_CONFIG_FILE_BYTES + 1024 },
  );
  return parseConfigJsonObject(blobText, relPosixPath);
}

async function readContainedJsonFile(
  repoReal: string,
  relPosixPath: string,
  isSparseCheckout: () => Promise<boolean>,
): Promise<Record<string, unknown> | null> {
  const candidate = path.join(repoReal, ...relPosixPath.split('/'));
  let realFile: string;
  try {
    realFile = await fs.realpath(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (await isSparseCheckout()) {
        return readJsonFromHeadBlob(repoReal, relPosixPath);
      }
      return null;
    }
    throw err;
  }
  if (!isPathInsideRoot(repoReal, realFile)) {
    throw new Error(`Sparse profile config escapes repository root: ${relPosixPath}`);
  }
  const stat = await fs.stat(realFile);
  if (!stat.isFile()) {
    throw new Error(`Sparse profile config is not a regular file: ${relPosixPath}`);
  }
  if (stat.size > MAX_CONFIG_FILE_BYTES) {
    throw new Error(`Sparse profile config exceeds size limit (${MAX_CONFIG_FILE_BYTES} bytes): ${relPosixPath}`);
  }
  return parseConfigJsonObject(await fs.readFile(realFile, 'utf8'), relPosixPath);
}

async function loadWorktreeSparseProfiles(baseRepo: string): Promise<LoadedSparseProfiles> {
  const empty: LoadedSparseProfiles = { profiles: [], byId: new Map() };
  if (typeof baseRepo !== 'string' || !baseRepo.trim() || !path.isAbsolute(baseRepo) || baseRepo.includes('\0')) {
    return empty;
  }
  let repoReal: string;
  try {
    repoReal = await fs.realpath(baseRepo);
  } catch {
    return empty;
  }

  let sparseCheckoutPromise: Promise<boolean> | null = null;
  const isSparseCheckout = () => {
    if (!sparseCheckoutPromise) {
      sparseCheckoutPromise = hasSparseCheckoutInfo(repoReal);
    }
    return sparseCheckoutPromise;
  };

  let rootConfig: Record<string, unknown> | null;
  try {
    rootConfig = await readContainedJsonFile(repoReal, WORKTREE_PROFILES_CONFIG_REL_PATH, isSparseCheckout);
  } catch (err) {
    log.warn(
      `[sparseProfiles] failed reading ${WORKTREE_PROFILES_CONFIG_REL_PATH} in ${baseRepo}:`,
      err instanceof Error ? err.message : String(err),
    );
    return empty;
  }
  if (!rootConfig) return empty;

  const rawEntries = new Map<string, unknown>();
  if (rootConfig.profiles_file !== undefined) {
    const delegatedRel = parseSafeRelativeFilePath(rootConfig.profiles_file);
    if (!delegatedRel) {
      log.warn(`[sparseProfiles] invalid profiles_file in ${baseRepo}`);
      return empty;
    }
    try {
      const delegated = await readContainedJsonFile(repoReal, delegatedRel, isSparseCheckout);
      if (delegated && isPlainObject(delegated.profiles)) {
        for (const [id, entry] of Object.entries(delegated.profiles)) {
          rawEntries.set(id, entry);
        }
      }
    } catch (err) {
      log.warn(
        `[sparseProfiles] failed reading delegated profiles_file "${delegatedRel}" in ${baseRepo}:`,
        err instanceof Error ? err.message : String(err),
      );
      return empty;
    }
  }

  if (rootConfig.profiles !== undefined) {
    if (!isPlainObject(rootConfig.profiles)) {
      log.warn(`[sparseProfiles] invalid inline profiles object in ${baseRepo}`);
      return empty;
    }
    for (const [id, entry] of Object.entries(rootConfig.profiles)) {
      rawEntries.set(id, entry);
    }
  }

  const excluded = new Set<string>();
  if (Array.isArray(rootConfig.exclude_profiles)) {
    for (const item of rootConfig.exclude_profiles) {
      if (typeof item === 'string' && item.trim()) excluded.add(item.trim());
    }
  }

  const profiles: ResolvedWorktreeSparseProfile[] = [];
  const byId = new Map<string, ResolvedWorktreeSparseProfile>();
  for (const [id, entry] of rawEntries) {
    if (profiles.length >= MAX_PROFILES) break;
    if (excluded.has(id)) continue;
    const parsed = parseProfileEntry(id, entry);
    if (!parsed) continue;
    profiles.push(parsed);
    byId.set(parsed.id, parsed);
  }

  const rawDefault = typeof rootConfig.default_profile === 'string' ? rootConfig.default_profile.trim() : '';
  const defaultProfile = rawDefault && byId.has(rawDefault) ? rawDefault : undefined;

  return {
    profiles,
    byId,
    ...(defaultProfile ? { defaultProfile } : {}),
  };
}

export async function listWorktreeSparseProfiles(baseRepo: string): Promise<ListSparseProfilesResp> {
  const loaded = await loadWorktreeSparseProfiles(baseRepo);
  return {
    profiles: loaded.profiles.map(({ id, label, summary, pathCount }) => ({
      id,
      ...(label ? { label } : {}),
      ...(summary ? { summary } : {}),
      pathCount,
    })),
    ...(loaded.defaultProfile ? { defaultProfile: loaded.defaultProfile } : {}),
  };
}

export async function resolveWorktreeSparseProfile(
  baseRepo: string,
  profileId: string,
): Promise<ResolvedWorktreeSparseProfile | null> {
  if (!isValidWorktreeSparseProfileId(profileId)) return null;
  const loaded = await loadWorktreeSparseProfiles(baseRepo);
  return loaded.byId.get(profileId) ?? null;
}

export async function requireWorktreeSparseProfile(
  baseRepo: string,
  profileId: string,
): Promise<ResolvedWorktreeSparseProfile> {
  const profile = await resolveWorktreeSparseProfile(baseRepo, profileId);
  if (!profile) throw new Error(`未找到或无效的稀疏检出档位 "${profileId}"，已停止恢复以避免完整检出`);
  return profile;
}

function collapseConeSparsePaths(sparsePaths: readonly string[]): string[] {
  const unique = [...new Set(sparsePaths.map((item) => item.replace(/^\/+|\/+$/g, '')).filter(Boolean))].sort(
    (left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right),
  );
  const kept: string[] = [];
  for (const candidate of unique) {
    if (kept.some((ancestor) => candidate.startsWith(ancestor + '/'))) continue;
    kept.push(candidate);
  }
  return kept;
}

export function expectedConeSparseCheckoutLines(sparsePaths: readonly string[], ignoreCase: boolean): Set<string> {
  const expected = new Set<string>(['/*', '!/*/']);
  const dirs = collapseConeSparsePaths(ignoreCase ? sparsePaths.map(foldGitPathCase) : sparsePaths);
  const parents = new Set<string>();
  for (const dir of dirs) {
    const segments = dir.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      parents.add(segments.slice(0, index).join('/'));
    }
  }
  for (const prefix of [...parents].sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right))) {
    expected.add('/' + prefix + '/');
    expected.add('!/' + prefix + '/*/');
  }
  for (const dir of dirs) expected.add('/' + dir + '/');
  return expected;
}

export function foldGitPathCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export async function readSparseCheckoutIgnoreCase(cwd: string, fromGitDir = false): Promise<boolean> {
  try {
    const { stdout } = await gitExec([
      ...(fromGitDir ? ['--git-dir=.'] : []), 'config', '--type=bool', '--get', 'core.ignoreCase',
    ], cwd);
    return stdout.trim() === 'true';
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1) return false;
    throw error;
  }
}

export interface ConeSparsePathMatcher { selected: ReadonlySet<string>; selectedPrefixes: ReadonlySet<string>; ignoreCase: boolean; }
export function createConeSparsePathMatcher(sparsePaths: readonly string[], ignoreCase: boolean): ConeSparsePathMatcher {
  const selected = new Set<string>();
  const selectedPrefixes = new Set<string>();
  for (const dir of sparsePaths) {
    const cleanDir = (ignoreCase ? foldGitPathCase(dir) : dir).replace(/^\/+|\/+$/g, '');
    if (!cleanDir) continue;
    selected.add(cleanDir);
    selectedPrefixes.add(cleanDir);
    for (let slash = cleanDir.indexOf('/'); slash >= 0; slash = cleanDir.indexOf('/', slash + 1)) selectedPrefixes.add(cleanDir.slice(0, slash));
  }
  return { selected, selectedPrefixes, ignoreCase };
}
export function isPathCoveredByConeSparsePathMatcher(relPath: string, matcher: ConeSparsePathMatcher): boolean {
  const normalized = (matcher.ignoreCase ? foldGitPathCase(relPath) : relPath).replace(/^\/+/, '');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash < 0) return true;
  const parent = normalized.slice(0, lastSlash);
  if (matcher.selectedPrefixes.has(normalized) || matcher.selected.has(parent) || matcher.selectedPrefixes.has(parent)) return true;
  for (let slash = parent.lastIndexOf('/'); slash >= 0; slash = parent.lastIndexOf('/', slash - 1)) {
    if (matcher.selectedPrefixes.has(parent.slice(0, slash))) return true;
  }
  return false;
}

export function isPathCoveredByConeSparsePaths(relPath: string, sparsePaths: readonly string[], ignoreCase: boolean): boolean {
  const normalized = (ignoreCase ? foldGitPathCase(relPath) : relPath).replace(/^\/+/, '');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash < 0) return true;
  const parent = normalized.slice(0, lastSlash);
  for (const dir of sparsePaths) {
    const cleanDir = (ignoreCase ? foldGitPathCase(dir) : dir).replace(/^\/+|\/+$/g, '');
    if (!cleanDir) continue;
    if (normalized === cleanDir || normalized.startsWith(cleanDir + '/')) return true;
    if (cleanDir.startsWith(parent + '/')) return true;
  }
  return false;
}

export function shouldSkipLfsSmudgeForSparseProfile(
  profile: Pick<ResolvedWorktreeSparseProfile, 'lfsInclude' | 'lfsExclude'>,
): boolean {
  return profile.lfsInclude.length === 0 && profile.lfsExclude.includes('*');
}

function isUnsupportedSparseIndexFlagError(err: unknown): boolean {
  if (!(err instanceof GitExecError)) return false;
  return err.exitCode === 129 || /sparse-index|unknown option|usage:/i.test(err.stderr);
}

export async function configureWorktreeSparseProfile(
  worktreePath: string,
  profile: SparseWorktreeCheckoutProfile,
  gitOptions?: GitExecOpts,
): Promise<void> {
  const extraEnv: Record<string, string> = {
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    ...(gitOptions?.extraEnv ?? {}),
    ...(shouldSkipLfsSmudgeForSparseProfile(profile) ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
  };
  const opts: GitExecOpts = {
    ...gitOptions,
    disableAutoMaintenance: true,
    extraEnv,
  };

  const sparseCheckoutOpts = { ...opts, enableLongPaths: true };
  const sparseSetArgs = [
    ...(profile.ignoreCase === undefined ? [] : ['-c', 'core.ignoreCase=' + String(profile.ignoreCase)]),
    'sparse-checkout', 'set', '--cone',
  ];
  let sparseIndexEnabled = true;
  try {
    await gitExec(
      [...sparseSetArgs, '--sparse-index', '--', ...profile.sparsePaths],
      worktreePath,
      sparseCheckoutOpts,
    );
  } catch (err) {
    if (!isUnsupportedSparseIndexFlagError(err)) throw err;
    sparseIndexEnabled = false;
    try {
      await gitExec(
        [...sparseSetArgs, '--no-sparse-index', '--', ...profile.sparsePaths],
        worktreePath,
        sparseCheckoutOpts,
      );
    } catch (fallbackErr) {
      if (!isUnsupportedSparseIndexFlagError(fallbackErr)) throw fallbackErr;
      await gitExec(
        [...sparseSetArgs, '--', ...profile.sparsePaths],
        worktreePath,
        sparseCheckoutOpts,
      );
    }
  }

  if (profile.ignoreCase !== undefined) {
    const { stdout } = await gitExec(['config', '--local', '--type=bool', '--get', 'extensions.worktreeConfig'], worktreePath, opts);
    if (stdout.trim() !== 'true') throw new Error('Sparse recovery requires worktree-local Git configuration.');
    await gitExec(['config', '--worktree', '--replace-all', 'core.ignoreCase', String(profile.ignoreCase)], worktreePath, opts);
  }
  if (sparseIndexEnabled) {
    await gitExec(
      ['config', '--worktree', '--replace-all', 'advice.sparseIndexExpanded', 'false'],
      worktreePath,
      opts,
    );
  }
  await gitExec(
    ['config', '--worktree', '--replace-all', 'lfs.fetchinclude', profile.lfsInclude.join(',')],
    worktreePath,
    opts,
  );
  await gitExec(
    ['config', '--worktree', '--replace-all', 'lfs.fetchexclude', profile.lfsExclude.join(',')],
    worktreePath,
    opts,
  );
  await gitExec(
    ['config', '--worktree', '--replace-all', WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY, profile.id],
    worktreePath,
    opts,
  );
}

export async function applyWorktreeSparseProfile(
  worktreePath: string,
  profile: ResolvedWorktreeSparseProfile,
  gitOptions?: GitExecOpts,
  onCheckoutComplete?: () => void,
): Promise<void> {
  await configureWorktreeSparseProfile(worktreePath, profile, gitOptions);
  const extraEnv: Record<string, string> = {
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    ...(gitOptions?.extraEnv ?? {}),
    ...(shouldSkipLfsSmudgeForSparseProfile(profile) ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
  };
  const checkoutOpts: GitExecOpts = {
    ...gitOptions,
    disableAutoMaintenance: true,
    extraEnv,
  };
  const { stdout } = await gitExec(['rev-parse', '--verify', 'HEAD'], worktreePath, checkoutOpts);
  const head = stdout.trim();
  await gitExec(['read-tree', '-m', '-u', '--no-recurse-submodules', head], worktreePath, {
    ...checkoutOpts,
    enableLongPaths: true,
  });
  onCheckoutComplete?.();
  await gitExec(
    ['hook', 'run', '--ignore-missing', 'post-checkout', '--', head, head, '0'],
    worktreePath,
    checkoutOpts,
  );
}
