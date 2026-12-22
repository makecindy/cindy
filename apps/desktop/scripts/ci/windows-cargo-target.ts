import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const WINDOWS_CARGO_CACHE_NAMESPACE = 'cindy-cargo';
export const WINDOWS_CARGO_MAX_PATH_BUDGET = 240;
export const WINDOWS_CARGO_ESTIMATED_MAX_RELATIVE_OUTPUT_LENGTH = 160;
export const WINDOWS_CARGO_MAX_DEFAULT_TARGET_DIR_LENGTH =
  WINDOWS_CARGO_MAX_PATH_BUDGET - WINDOWS_CARGO_ESTIMATED_MAX_RELATIVE_OUTPUT_LENGTH;

export interface ResolveWindowsCargoTargetDirOptions {
  defaultTargetDir: string;
  repoRoot: string;
  shortKey: string;
  isolateSubdir?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  tmpdir?: string;
  platform?: NodeJS.Platform;
  maxDefaultTargetDirLength?: number;
}

export interface StagePatchedWindowsExecutableOptions {
  builtExe: string;
  destExe: string;
  patchExecutable: (stagedExePath: string) => void;
}

function joinCargoCandidate(baseDir: string, ...segments: string[]): string {
  const isWindowsStylePath = /^[a-zA-Z]:[\\/]|^\\\\/.test(baseDir) || baseDir.includes('\\');
  return isWindowsStylePath ? path.win32.join(baseDir, ...segments) : path.join(baseDir, ...segments);
}

function sanitizeShortKey(shortKey: string): string {
  const normalized = shortKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!normalized) {
    throw new Error('Windows Cargo shortKey must contain at least one alphanumeric character');
  }
  return normalized;
}

export function resolveWindowsCargoExecutable(
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (targetPath: string) => boolean = fs.existsSync,
  homedir: () => string = os.homedir,
): string {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const pushCandidate = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  pushCandidate(env.CARGO);
  const userProfile = env.USERPROFILE?.trim();
  if (userProfile) {
    pushCandidate(joinCargoCandidate(userProfile, '.cargo', 'bin', 'cargo.exe'));
  }
  const homeDir = homedir()?.trim();
  if (homeDir) {
    pushCandidate(joinCargoCandidate(homeDir, '.cargo', 'bin', 'cargo.exe'));
  }

  return candidates.find((candidate) => existsSync(candidate)) ?? 'cargo';
}

export function computeWindowsCargoRepoHash(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalizedRepoRoot = pathApi.resolve(repoRoot);
  const canonicalInput = platform === 'win32' ? normalizedRepoRoot.toLowerCase() : normalizedRepoRoot;
  return createHash('sha256').update(canonicalInput).digest('hex').slice(0, 8);
}

export function resolveWindowsCargoTargetDir(
  options: ResolveWindowsCargoTargetDirOptions,
): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const env = options.env ?? process.env;
  const rawEnvTargetDir = env.CARGO_TARGET_DIR?.trim();

  if (rawEnvTargetDir) {
    const baseDir =
      options.cwd?.trim() || (platform === process.platform ? process.cwd() : options.repoRoot);
    const resolvedEnvTargetDir = pathApi.resolve(baseDir, rawEnvTargetDir);
    const isolateSubdir = options.isolateSubdir?.trim();
    return isolateSubdir
      ? pathApi.join(resolvedEnvTargetDir, isolateSubdir)
      : resolvedEnvTargetDir;
  }

  if (platform !== 'win32') {
    return options.defaultTargetDir;
  }

  const normalizedDefault = pathApi.normalize(options.defaultTargetDir);
  const threshold =
    options.maxDefaultTargetDirLength ?? WINDOWS_CARGO_MAX_DEFAULT_TARGET_DIR_LENGTH;
  if (normalizedDefault.length <= threshold) {
    return normalizedDefault;
  }

  const repoHash8 = computeWindowsCargoRepoHash(options.repoRoot, platform);
  const safeShortKey = sanitizeShortKey(options.shortKey);
  const baseTmpDir = options.tmpdir ?? os.tmpdir();
  const shortTargetDir = pathApi.join(
    baseTmpDir,
    WINDOWS_CARGO_CACHE_NAMESPACE,
    `${repoHash8}-${safeShortKey}`,
  );
  return shortTargetDir.length < normalizedDefault.length ? shortTargetDir : normalizedDefault;
}

export function stagePatchedWindowsExecutable(
  options: StagePatchedWindowsExecutableOptions,
): void {
  const { builtExe, destExe, patchExecutable } = options;
  const destDir = path.dirname(destExe);
  fs.mkdirSync(destDir, { recursive: true });
  const parsed = path.parse(destExe);
  const tempExe = path.join(
    destDir,
    `${parsed.name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp${parsed.ext}`,
  );
  let moved = false;
  try {
    fs.copyFileSync(builtExe, tempExe);
    patchExecutable(tempExe);
    fs.renameSync(tempExe, destExe);
    moved = true;
  } finally {
    if (!moved) {
      try {
        fs.rmSync(tempExe, { force: true });
      } catch {
      }
    }
  }
}
