import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeBinary,
  type BinaryInfo,
} from '../../src/main/localDb/nativeAbiProbe';

export const BETTER_SQLITE3_REBUILD_CACHE_SCHEMA_VERSION = 1;
export const BETTER_SQLITE3_REBUILD_CACHE_DISABLE_ENV = 'CINDY_DISABLE_REBUILD_CACHE';
export const BETTER_SQLITE3_CACHE_FILENAME = 'better_sqlite3.node';
export const BETTER_SQLITE3_CACHE_DIGEST_FILENAME = 'better_sqlite3.node.sha256';

export interface BetterSqlite3CacheKeyPayload {
  schemaVersion: number;
  platform: string;
  arch: string;
  electronVersion: string;
  electronAbi: string;
  betterSqlite3Version: string;
  packageJsonHash: string;
  bindingGypHash: string;
  srcAndDepsTreeHash: string;
}

export interface BetterSqlite3CacheDescriptor {
  key: string;
  payload: BetterSqlite3CacheKeyPayload;
}

export type BetterSqlite3BinaryValidationResult =
  | { ok: true; info: BinaryInfo; sha256: string }
  | { ok: false; reason: string };

export interface ElectronRebuildParams {
  buildPath: string;
  electronVersion: string;
  arch: string;
  force: boolean;
  onlyModules: string[];
}

export interface BetterSqlite3RebuildLogger {
  log: (message: string) => void;
  warn: (message: string) => void;
}

export interface BetterSqlite3RebuildCacheOptions {
  buildPath: string;
  electronVersion: string;
  platform: string;
  arch: string;
  extraModules?: string[];
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  expectedNodeAbi?: string | null;
  rebuild: (options: ElectronRebuildParams) => Promise<void>;
  logger?: BetterSqlite3RebuildLogger;
}

export interface BetterSqlite3RebuildCacheResult {
  cacheHit: boolean;
  cacheKey: string | null;
  cachePath: string | null;
  nativePath: string;
  rebuiltModules: string[];
}

interface NodeAbiModule {
  getAbi: (target: string, runtime?: string) => string;
}

const DEFAULT_DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function expectedBinaryFormatForPlatform(platform: string): BinaryInfo['format'] | null {
  if (platform === 'win32') return 'pe';
  if (platform === 'linux') return 'elf';
  if (platform === 'darwin' || platform === 'mas') return 'macho';
  return null;
}

export function isRebuildCacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[BETTER_SQLITE3_REBUILD_CACHE_DISABLE_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function resolveDefaultBetterSqlite3CacheDir(desktopRoot: string = DEFAULT_DESKTOP_ROOT): string {
  return path.join(desktopRoot, 'node_modules', '.cache', 'cindy-electron-rebuild');
}

export function resolveElectronNodeAbi(electronVersion: string): string | null {
  try {
    const desktopRequire = createRequire(path.join(DEFAULT_DESKTOP_ROOT, 'package.json'));
    let nodeAbi: NodeAbiModule;
    try {
      const rebuildEntry = desktopRequire.resolve('@electron/rebuild');
      nodeAbi = createRequire(rebuildEntry)('node-abi') as NodeAbiModule;
    } catch {
      nodeAbi = desktopRequire('node-abi') as NodeAbiModule;
    }
    const abi = nodeAbi.getAbi(electronVersion, 'electron');
    return typeof abi === 'string' && /^\d+$/.test(abi) ? abi : null;
  } catch {
    return null;
  }
}

function hashDirectoryTree(rootDir: string, relativeRoots: readonly string[]): string | null {
  const hash = createHash('sha256');
  const walk = (relativeDir: string): boolean => {
    const fullDir = path.join(rootDir, relativeDir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullDir);
    } catch {
      return false;
    }
    if (!stat.isDirectory()) return false;
    const entries = fs.readdirSync(fullDir, { withFileTypes: true });
    entries.sort((left, right) => compareCodeUnits(left.name, right.name));
    for (const entry of entries) {
      const childRelative = `${relativeDir}/${entry.name}`;
      const childFull = path.join(fullDir, entry.name);
      if (entry.isDirectory()) {
        if (!walk(childRelative)) return false;
        continue;
      }
      if (entry.isFile()) {
        const content = fs.readFileSync(childFull);
        hash.update(childRelative);
        hash.update('\0');
        hash.update(String(content.byteLength));
        hash.update('\0');
        hash.update(content);
        hash.update('\0');
        continue;
      }
      if (entry.isSymbolicLink()) {
        let targetStat: fs.Stats;
        try {
          targetStat = fs.statSync(childFull);
        } catch {
          return false;
        }
        if (targetStat.isDirectory()) {
          if (!walk(childRelative)) return false;
        } else if (targetStat.isFile()) {
          const content = fs.readFileSync(childFull);
          hash.update(childRelative);
          hash.update('\0');
          hash.update(String(content.byteLength));
          hash.update('\0');
          hash.update(content);
          hash.update('\0');
        }
      }
    }
    return true;
  };

  for (const rel of relativeRoots) {
    if (!walk(rel)) return null;
  }
  return hash.digest('hex');
}

export function computeBetterSqlite3CacheKey(input: {
  sqliteDir: string;
  platform: string;
  arch: string;
  electronVersion: string;
  electronAbi: string;
}): BetterSqlite3CacheDescriptor | null {
  const packageJsonPath = path.join(input.sqliteDir, 'package.json');
  const bindingGypPath = path.join(input.sqliteDir, 'binding.gyp');
  if (!fs.existsSync(packageJsonPath) || !fs.existsSync(bindingGypPath)) {
    return null;
  }

  let packageJsonBytes: Buffer;
  let bindingGypBytes: Buffer;
  let betterSqlite3Version: string;
  try {
    packageJsonBytes = fs.readFileSync(packageJsonPath);
    bindingGypBytes = fs.readFileSync(bindingGypPath);
    const parsed = JSON.parse(packageJsonBytes.toString('utf8')) as { version?: unknown };
    if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
      return null;
    }
    betterSqlite3Version = parsed.version.trim();
  } catch {
    return null;
  }

  const srcAndDepsTreeHash = hashDirectoryTree(input.sqliteDir, ['deps', 'src']);
  if (!srcAndDepsTreeHash) {
    return null;
  }

  const payload: BetterSqlite3CacheKeyPayload = {
    schemaVersion: BETTER_SQLITE3_REBUILD_CACHE_SCHEMA_VERSION,
    platform: input.platform,
    arch: input.arch,
    electronVersion: input.electronVersion,
    electronAbi: input.electronAbi,
    betterSqlite3Version,
    packageJsonHash: sha256Buffer(packageJsonBytes),
    bindingGypHash: sha256Buffer(bindingGypBytes),
    srcAndDepsTreeHash,
  };
  const key = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { key, payload };
}

export function validateBetterSqlite3Binary(
  filePath: string,
  expected: {
    platform: string;
    arch: string;
    expectedNodeAbi: string;
    expectedSha256?: string;
  },
): BetterSqlite3BinaryValidationResult {
  const expectedFormat = expectedBinaryFormatForPlatform(expected.platform);
  if (!expectedFormat) {
    return { ok: false, reason: `unsupported platform ${expected.platform}` };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { ok: false, reason: `binary missing at ${filePath}` };
  }
  if (!stat.isFile() || stat.size === 0) {
    return { ok: false, reason: `binary is empty or not a regular file: ${filePath}` };
  }

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    return {
      ok: false,
      reason: `failed to read binary ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const sha256 = sha256Buffer(bytes);
  if (expected.expectedSha256 !== undefined) {
    const normalizedExpected = expected.expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
      return {
        ok: false,
        reason: `invalid expected sha256 digest for ${filePath}`,
      };
    }
    if (sha256 !== normalizedExpected) {
      return {
        ok: false,
        reason: `binary sha256 ${sha256} does not match expected ${normalizedExpected}`,
      };
    }
  }

  const info = describeBinary(bytes);
  if (!info) {
    return { ok: false, reason: `corrupt or unrecognized native binary header: ${filePath}` };
  }
  if (info.format !== expectedFormat) {
    return {
      ok: false,
      reason: `binary format ${info.format} does not match ${expected.platform} (expected ${expectedFormat})`,
    };
  }
  if (!info.arches.includes(expected.arch)) {
    return {
      ok: false,
      reason: `binary arch [${info.arches.join(', ')}] does not match target ${expected.arch}`,
    };
  }
  if (info.abi.kind !== 'node') {
    return {
      ok: false,
      reason: `binary ABI kind ${info.abi.kind} is missing node_register_module_v<N> symbol`,
    };
  }
  if (info.abi.modules !== expected.expectedNodeAbi) {
    return {
      ok: false,
      reason: `binary NODE_MODULE_VERSION ${info.abi.modules} does not match expected ${expected.expectedNodeAbi}`,
    };
  }
  return { ok: true, info, sha256 };
}

function readCacheBinaryDigest(digestPath: string): string | null {
  try {
    const raw = fs.readFileSync(digestPath, 'utf8').trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function removeCacheEntryBestEffort(cachePath: string, digestPath: string): void {
  for (const target of [cachePath, digestPath]) {
    try {
      fs.rmSync(target, { force: true });
    } catch {
    }
  }
}

function writeCacheBinaryAtomically(
  sourcePath: string,
  destinationPath: string,
  digestPath: string,
  expectedSha256: string,
): void {
  const dir = path.dirname(destinationPath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tempBinaryPath = path.join(dir, `.${BETTER_SQLITE3_CACHE_FILENAME}.${suffix}`);
  const tempDigestPath = path.join(dir, `.${BETTER_SQLITE3_CACHE_DIGEST_FILENAME}.${suffix}`);
  try {
    fs.copyFileSync(sourcePath, tempBinaryPath);
    const stagedSha256 = sha256Buffer(fs.readFileSync(tempBinaryPath));
    if (stagedSha256 !== expectedSha256) {
      throw new Error(
        `staged binary sha256 ${stagedSha256} does not match validated ${expectedSha256}`,
      );
    }
    fs.writeFileSync(tempDigestPath, `${expectedSha256}\n`, 'utf8');
    fs.renameSync(tempBinaryPath, destinationPath);
    fs.renameSync(tempDigestPath, digestPath);
  } catch (error) {
    for (const tempFile of [tempBinaryPath, tempDigestPath]) {
      try {
        fs.rmSync(tempFile, { force: true });
      } catch {
      }
    }
    throw error;
  }
}

export async function rebuildOrRestoreBetterSqlite3(
  options: BetterSqlite3RebuildCacheOptions,
): Promise<BetterSqlite3RebuildCacheResult> {
  const logger = options.logger ?? console;
  const env = options.env ?? process.env;
  const extraModules = options.extraModules ?? [];
  const cacheDir = options.cacheDir ?? resolveDefaultBetterSqlite3CacheDir();
  const sqliteDir = path.join(options.buildPath, 'node_modules', 'better-sqlite3');
  const sqliteBuildDir = path.join(sqliteDir, 'build');
  const sqliteNative = path.join(sqliteBuildDir, 'Release', BETTER_SQLITE3_CACHE_FILENAME);

  const disabled = isRebuildCacheDisabled(env);
  const electronAbi =
    options.expectedNodeAbi !== undefined
      ? options.expectedNodeAbi
      : resolveElectronNodeAbi(options.electronVersion);
  const descriptor =
    electronAbi !== null
      ? computeBetterSqlite3CacheKey({
          sqliteDir,
          platform: options.platform,
          arch: options.arch,
          electronVersion: options.electronVersion,
          electronAbi,
        })
      : null;
  const cachePath = descriptor
    ? path.join(cacheDir, descriptor.key, BETTER_SQLITE3_CACHE_FILENAME)
    : null;
  const cacheDigestPath = descriptor
    ? path.join(cacheDir, descriptor.key, BETTER_SQLITE3_CACHE_DIGEST_FILENAME)
    : null;

  if (
    !disabled &&
    descriptor &&
    electronAbi &&
    cachePath &&
    cacheDigestPath &&
    fs.existsSync(cachePath)
  ) {
    const expectedSha256 = readCacheBinaryDigest(cacheDigestPath);
    const validation: BetterSqlite3BinaryValidationResult = expectedSha256
      ? validateBetterSqlite3Binary(cachePath, {
          platform: options.platform,
          arch: options.arch,
          expectedNodeAbi: electronAbi,
          expectedSha256,
        })
      : {
          ok: false,
          reason: `cache digest missing or invalid at ${cacheDigestPath}`,
        };
    if (validation.ok) {
      let restoredFromCache = false;
      try {
        fs.rmSync(sqliteBuildDir, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(sqliteNative), { recursive: true });
        fs.copyFileSync(cachePath, sqliteNative);
        if (!fs.existsSync(sqliteNative)) {
          throw new Error(`restored binary missing at ${sqliteNative}`);
        }
        const restoredSha256 = sha256Buffer(fs.readFileSync(sqliteNative));
        if (restoredSha256 !== validation.sha256) {
          throw new Error(
            `restored binary sha256 ${restoredSha256} does not match expected ${validation.sha256}`,
          );
        }
        restoredFromCache = true;
      } catch (error) {
        logger.warn(
          `[forge:afterCopy] better-sqlite3 cache restore failed (${error instanceof Error ? error.message : String(error)}); falling back to full rebuild`,
        );
        fs.rmSync(sqliteBuildDir, { recursive: true, force: true });
      }
      if (restoredFromCache) {
        logger.log(
          `[forge:afterCopy] better-sqlite3 rebuild cache hit (${descriptor.key.slice(0, 12)}) for Electron ${options.electronVersion} ABI ${electronAbi} (${options.platform}-${options.arch})`,
        );
        if (extraModules.length > 0) {
          logger.log(
            `[forge:afterCopy] rebuilding native modules (${extraModules.join(', ')}) for Electron ${options.electronVersion} (${options.arch})...`,
          );
          await options.rebuild({
            buildPath: options.buildPath,
            electronVersion: options.electronVersion,
            arch: options.arch,
            force: true,
            onlyModules: extraModules,
          });
        }
        return {
          cacheHit: true,
          cacheKey: descriptor.key,
          cachePath,
          nativePath: sqliteNative,
          rebuiltModules: [...extraModules],
        };
      }
    } else {
      logger.warn(
        `[forge:afterCopy] better-sqlite3 cache entry rejected (${validation.reason}); falling back to full rebuild`,
      );
      removeCacheEntryBestEffort(cachePath, cacheDigestPath);
    }
  } else if (disabled) {
    logger.log(
      `[forge:afterCopy] better-sqlite3 rebuild cache bypassed (${BETTER_SQLITE3_REBUILD_CACHE_DISABLE_ENV}); rebuilding from source`,
    );
  }

  const onlyModules = ['better-sqlite3', ...extraModules];
  logger.log(
    `[forge:afterCopy] rebuilding native modules (${onlyModules.join(', ')}) for Electron ${options.electronVersion} (${options.arch})...`,
  );
  await options.rebuild({
    buildPath: options.buildPath,
    electronVersion: options.electronVersion,
    arch: options.arch,
    force: true,
    onlyModules,
  });

  if (!fs.existsSync(sqliteNative)) {
    throw new Error(`[forge:afterCopy] rebuild reported success but ${sqliteNative} is missing`);
  }

  if (descriptor && electronAbi && cachePath && cacheDigestPath) {
    const builtValidation = validateBetterSqlite3Binary(sqliteNative, {
      platform: options.platform,
      arch: options.arch,
      expectedNodeAbi: electronAbi,
    });
    if (builtValidation.ok) {
      try {
        writeCacheBinaryAtomically(sqliteNative, cachePath, cacheDigestPath, builtValidation.sha256);
        logger.log(
          `[forge:afterCopy] cached better-sqlite3 rebuild (${descriptor.key.slice(0, 12)}) -> ${cachePath}`,
        );
      } catch (error) {
        logger.warn(
          `[forge:afterCopy] failed to write better-sqlite3 rebuild cache (${error instanceof Error ? error.message : String(error)}); continuing packaging`,
        );
      }
    } else {
      logger.warn(
        `[forge:afterCopy] skipping better-sqlite3 cache write because rebuilt binary failed validation (${builtValidation.reason})`,
      );
    }
  }

  return {
    cacheHit: false,
    cacheKey: descriptor?.key ?? null,
    cachePath,
    nativePath: sqliteNative,
    rebuiltModules: onlyModules,
  };
}
