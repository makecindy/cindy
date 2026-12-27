import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import Database from 'better-sqlite3';

import { createLogger, maskPath } from '../logger';
import {
  assertCjkSegRegistered,
  ensureCjkFtsTempTriggersInstalled,
  registerCjkSeg,
} from './registerCjkSeg';

const log = createLogger('localDb/betterSqliteFactory');

export const BETTER_SQLITE_NATIVE_BINDING_ENV = 'XDT_BETTER_SQLITE3_NATIVE_BINDING';
const BETTER_SQLITE_NATIVE_MODULE = 'better-sqlite3';

const DB_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

type ProcessVersionsLike = {
  electron?: string;
  node: string;
};

type ResolveNativeBindingOptions = {
  arch?: string;
  isPackaged?: boolean;
  moduleVersion?: string;
  platform?: string;
  roots?: string[];
};

type EnvLike = Partial<Record<string, string | undefined>>;

export function getElectronNativeBindingPath(
  root: string,
  electronVersion: string,
  platform: string,
  arch: string,
  moduleVersion: string,
): string {
  return path.join(
    root,
    'node_modules',
    '.xdt-electron-native',
    `electron-${electronVersion}-${platform}-${arch}-${BETTER_SQLITE_NATIVE_MODULE}-${moduleVersion}`,
    'node_modules',
    BETTER_SQLITE_NATIVE_MODULE,
    'build',
    'Release',
    'better_sqlite3.node',
  );
}

export function resolveBetterSqliteNativeBinding(
  env: EnvLike = runtimeProcessEnv(),
  versions: ProcessVersionsLike = process.versions,
  options: ResolveNativeBindingOptions = {},
): string | undefined {
  if (!versions.electron) return undefined;

  const explicitBinding = env[BETTER_SQLITE_NATIVE_BINDING_ENV]?.trim();
  if (explicitBinding) return explicitBinding;
  if (options.isPackaged ?? isPackagedElectronRuntime(versions)) return undefined;

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  for (const root of options.roots ?? getDefaultNativeBindingRoots()) {
    const moduleVersion = options.moduleVersion ?? readBetterSqlitePackageVersion(root);
    if (!moduleVersion) continue;
    const candidate = getElectronNativeBindingPath(root, versions.electron, platform, arch, moduleVersion);
    if (fs.existsSync(candidate)) return candidate;
  }

  return undefined;
}

function runtimeProcessEnv(): EnvLike {
  const runtimeProcess = Reflect.get(globalThis, 'process') as
    | { env?: EnvLike }
    | undefined;
  return runtimeProcess?.env ?? {};
}

const moduleEntryRequire = createRequire(import.meta.url);

export function resolveBetterSqliteModuleEntry(): string | undefined {
  try {
    return moduleEntryRequire.resolve(BETTER_SQLITE_NATIVE_MODULE);
  } catch {
    return undefined;
  }
}

export function createBetterSqliteDatabase(
  filename: string | Buffer,
  options: Database.Options = {},
): Database.Database {
  const nativeBinding = resolveBetterSqliteNativeBinding();
  const finalOptions = nativeBinding && !options.nativeBinding
    ? { ...options, nativeBinding }
    : options;
  restrictDbFilePermissions(filename);
  const db = new Database(filename, finalOptions);
  try {
    restrictDbFilePermissions(filename);
    registerCjkSeg(db);
    assertCjkSegRegistered(db);
    ensureCjkFtsTempTriggersInstalled(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
    }
    throw err;
  }
}

export function restrictDbFilePermissions(filename: string | Buffer): void {
  if (process.platform === 'win32') return;
  if (typeof filename !== 'string') return;
  if (filename === '' || filename === ':memory:' || filename.startsWith('file::memory:')) return;

  const targets = [filename, ...DB_SIDECAR_SUFFIXES.map((suffix) => `${filename}${suffix}`)];
  for (const target of targets) {
    try {
      if ((fs.statSync(target).mode & 0o7777) !== 0o600) fs.chmodSync(target, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      log.warn('[localDb] chmod 0600 failed', maskPath(target), err);
    }
  }
}

function getDefaultNativeBindingRoots(): string[] {
  const roots: string[] = [];
  const cwd = process.cwd();
  addRoot(roots, cwd);

  let current = cwd;
  for (let depth = 0; depth < 5; depth++) {
    if (fs.existsSync(path.join(current, 'pnpm-workspace.yaml'))) {
      addRoot(roots, current);
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return roots;
}

function addRoot(roots: string[], root: string): void {
  const resolved = path.resolve(root);
  if (!roots.includes(resolved)) roots.push(resolved);
}

function readBetterSqlitePackageVersion(root: string): string | null {
  try {
    const pkgPath = path.join(root, 'node_modules', BETTER_SQLITE_NATIVE_MODULE, 'package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

function isPackagedElectronRuntime(versions: ProcessVersionsLike): boolean {
  if (!versions.electron) return false;
  const electronProcess = process as NodeJS.Process & {
    defaultApp?: boolean;
    resourcesPath?: string;
  };
  if (electronProcess.defaultApp) return false;
  const resourcesPath = electronProcess.resourcesPath;
  if (!resourcesPath) return false;
  return !resourcesPath.replaceAll('\\', '/').includes('/node_modules/electron/');
}
