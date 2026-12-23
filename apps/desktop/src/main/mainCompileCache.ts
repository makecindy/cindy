import { createHash } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import { constants, enableCompileCache, flushCompileCache, getCompileCacheDir } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from './logger.js';
import { isPathInsideForbiddenProfile } from './attachedClientDataCore.js';

const log = createLogger('main-compile-cache');

const CACHE_ROOT_DIR_NAME = 'main-compile-cache';

const PACKAGED_DIR = 'packaged';
const SOURCE_DIR = 'source';

export function mainBundleBuildId(
  version: string,
  bundleDir: string,
  listFiles: (dir: string) => string[] = (dir) => readdirSync(dir),
): string {
  let names: string[] = [];
  try {
    names = listFiles(bundleDir).filter((name) => name.endsWith('.js')).sort();
  } catch {
  }
  return `${version}-${createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 12)}`;
}

const { compileCacheStatus } = constants;
const STATUS_NAMES: Record<number, string> = {
  [compileCacheStatus.FAILED]: 'failed',
  [compileCacheStatus.ENABLED]: 'enabled',
  [compileCacheStatus.ALREADY_ENABLED]: 'already-enabled',
  [compileCacheStatus.DISABLED]: 'disabled',
};

export interface MainCompileCacheInstall {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  resourcesPath: string;
  homeDir: string;
}

export interface MainCompileCacheOptions extends MainCompileCacheInstall {
  userDataDir: string;
  buildId: string;
  forbiddenProfileDir?: string;
}

export interface MainCompileCacheRuntime {
  enableCompileCache(directory: string): { status: number };
  flushCompileCache(): void;
  getCompileCacheDir(): string | undefined;
  realpath(target: string): string;
}

export interface MainCompileCache {
  readonly status: string;
  flush(): void;
  pruneUnused(): Promise<void>;
}

export function mainCompileCacheAllowed(install: MainCompileCacheInstall): boolean {
  if (!install.isPackaged) return true;
  if (install.platform !== 'win32') return false;
  const relative = path.win32.relative(install.homeDir, install.resourcesPath);
  return relative !== ''
    && relative.split(path.win32.sep)[0] !== '..'
    && !path.win32.isAbsolute(relative);
}

const nodeRuntime: MainCompileCacheRuntime = {
  enableCompileCache: (directory) => enableCompileCache(directory),
  flushCompileCache: () => flushCompileCache(),
  getCompileCacheDir: () => getCompileCacheDir(),
  realpath: (target) => realpathSync.native(target),
};

function canonicalInstall(
  install: MainCompileCacheInstall,
  runtime: MainCompileCacheRuntime,
): MainCompileCacheInstall | null {
  if (!install.isPackaged || install.platform !== 'win32') return install;
  try {
    return { ...install, resourcesPath: runtime.realpath(install.resourcesPath), homeDir: runtime.realpath(install.homeDir) };
  } catch {
    return null;
  }
}

export function startMainCompileCache(
  options: MainCompileCacheOptions,
  runtime: MainCompileCacheRuntime = nodeRuntime,
): MainCompileCache {
  const root = path.join(options.userDataDir, CACHE_ROOT_DIR_NAME);
  const ownRoot = path.join(root, options.isPackaged ? PACKAGED_DIR : SOURCE_DIR);
  const forbidden = isPathInsideForbiddenProfile(
    root,
    options.forbiddenProfileDir,
    options.platform,
    runtime.realpath,
  );
  let status = 'not-allowed';
  let enabled = false;
  let preEnabled = false;
  let flushable = false;
  const install = forbidden ? null : canonicalInstall(options, runtime);
  if (install && mainCompileCacheAllowed(install)) {
    try {
      const result = runtime.enableCompileCache(path.join(ownRoot, options.buildId)).status;
      status = STATUS_NAMES[result] ?? String(result);
      enabled = result === compileCacheStatus.ENABLED;
      preEnabled = result === compileCacheStatus.ALREADY_ENABLED;
      flushable = enabled || preEnabled;
    } catch (error) {
      status = 'failed';
      log.warn('compile cache unavailable', { error: error instanceof Error ? error.name : 'unknown' });
    }
  } else if (!forbidden && runtime.getCompileCacheDir()) {
    status = 'enabled-by-environment';
    preEnabled = true;
  }
  if (status === 'enabled-by-environment') log.warn('compile cache enabled by the launch environment', { status });
  else log.info('compile cache', { status });
  const keep = enabled ? options.buildId : null;

  return {
    status,
    flush() {
      if (!flushable) return;
      try {
        runtime.flushCompileCache();
      } catch (error) {
        log.warn('compile cache flush failed', { error: error instanceof Error ? error.name : 'unknown' });
      }
    },
    async pruneUnused() {
      if (preEnabled || forbidden) return;
      if (isPathInsideForbiddenProfile(root, options.forbiddenProfileDir, options.platform, runtime.realpath)) {
        return;
      }
      await removeEntries(ownRoot, (name) => name !== keep);
      await removeEntries(root, (name) => name !== PACKAGED_DIR && name !== SOURCE_DIR);
    },
  };
}

async function removeEntries(dir: string, shouldRemove: (name: string) => boolean): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  await Promise.all(names.filter(shouldRemove).map(async (name) => {
    try {
      await fs.rm(path.join(dir, name), { recursive: true, force: true });
    } catch (error) {
      log.warn('compile cache prune failed', { error: error instanceof Error ? error.name : 'unknown' });
    }
  }));
}
