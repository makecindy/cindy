import { promises as fs } from 'node:fs';
import path from 'node:path';
import ignoreLib from 'ignore';

import { scopedLogger } from './logging.js';
import {
  BUILTIN_IGNORE_ALWAYS,
  BUILTIN_IGNORE_REVEALABLE,
  WATCH_ALWAYS_IGNORE,
} from './ignoreNames.js';

export { WATCH_ALWAYS_IGNORE } from './ignoreNames.js';

const log = scopedLogger('file-browser/ignore');

export interface Matcher {
  ignores(relPath: string, isDir: boolean): boolean;
}

export function createEventIgnoreMatcher(): Matcher {
  const ig = ignoreLib();
  ig.add(BUILTIN_IGNORE_ALWAYS);
  ig.add(WATCH_ALWAYS_IGNORE.map((name) => `${name}/`));
  return {
    ignores(relPath: string, isDir: boolean): boolean {
      const normalized = isDir && !relPath.endsWith('/') ? `${relPath}/` : relPath;
      return ig.ignores(normalized);
    },
  };
}

const VCS_IGNORE_DISABLED_SOURCE = '__vcs-disabled';

interface CacheEntry {
  matcher: Matcher;
  sourceName: string | null;
  sourceMtimeMs: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<Matcher>>();

function cacheKey(
  workdir: string,
  hideMetaFiles: boolean,
  honorVcsIgnore: boolean,
  showIgnoredDirs: boolean,
): string {
  return `${workdir} ${hideMetaFiles ? '1' : '0'} ${honorVcsIgnore ? 'vcs' : 'tree'}${showIgnoredDirs ? ' reveal' : ''}`;
}

export async function loadIgnoreMatcher(
  workdir: string,
  opts: {
    hideMetaFiles?: boolean;
    honorVcsIgnore?: boolean;
    showIgnoredDirs?: boolean;
  } = {},
): Promise<Matcher> {
  const hideMetaFiles = opts.hideMetaFiles ?? true;
  const honorVcsIgnore = opts.honorVcsIgnore ?? true;
  const showIgnoredDirs = opts.showIgnoredDirs ?? false;
  const key = cacheKey(workdir, hideMetaFiles, honorVcsIgnore, showIgnoredDirs);

  const pending = inflight.get(key);
  if (pending) return pending;

  const promise = (async (): Promise<Matcher> => {
    const cached = cache.get(key);
    if (cached && (await isCacheFresh(workdir, cached))) {
      return cached.matcher;
    }
    const built = await buildMatcher(workdir, hideMetaFiles, honorVcsIgnore, showIgnoredDirs);
    cache.set(key, built);
    return built.matcher;
  })();

  inflight.set(key, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(key);
  }
}

async function isCacheFresh(workdir: string, entry: CacheEntry): Promise<boolean> {
  if (entry.sourceName === VCS_IGNORE_DISABLED_SOURCE) return true;
  if (entry.sourceName !== '.gitignore') {
    try {
      await fs.stat(path.join(workdir, '.gitignore'));
      return false;
    } catch {
    }
  }
  if (entry.sourceName === null) {
    try {
      await fs.stat(path.join(workdir, '.p4ignore'));
      return false;
    } catch {
    }
    return true;
  }
  try {
    const st = await fs.stat(path.join(workdir, entry.sourceName));
    return st.mtimeMs === entry.sourceMtimeMs;
  } catch {
    return false;
  }
}

async function buildMatcher(
  workdir: string,
  hideMetaFiles: boolean,
  honorVcsIgnore: boolean,
  showIgnoredDirs: boolean,
): Promise<CacheEntry> {
  const ig = ignoreLib();
  ig.add(BUILTIN_IGNORE_ALWAYS);
  if (!showIgnoredDirs) ig.add(BUILTIN_IGNORE_REVEALABLE);

  let sourceName: string | null = honorVcsIgnore ? null : VCS_IGNORE_DISABLED_SOURCE;
  let sourceMtimeMs = 0;

  if (honorVcsIgnore) {
    for (const name of ['.gitignore', '.p4ignore']) {
      try {
        const filePath = path.join(workdir, name);
        let raw: string | null = null;
        let mtimeMs = 0;
        for (let attempt = 0; attempt < 3 && raw === null; attempt++) {
          const before = await fs.stat(filePath);
          const content = await fs.readFile(filePath, 'utf8');
          const after = await fs.stat(filePath);
          if (before.mtimeMs === after.mtimeMs) {
            raw = content;
            mtimeMs = after.mtimeMs;
          }
        }
        if (raw === null) {
          const st = await fs.stat(filePath);
          raw = await fs.readFile(filePath, 'utf8');
          mtimeMs = st.mtimeMs;
        }
        ig.add(raw);
        sourceName = name;
        sourceMtimeMs = mtimeMs;
        log.info(`loaded ${name} for ${workdir}`);
        break;
      } catch {
      }
    }
  }

  if (hideMetaFiles) {
    ig.add('*.meta');
  }

  const matcher: Matcher = {
    ignores(relPath: string, isDir: boolean): boolean {
      const normalized = isDir && !relPath.endsWith('/') ? `${relPath}/` : relPath;
      return ig.ignores(normalized);
    },
  };

  return { matcher, sourceName, sourceMtimeMs };
}

export function __clearCacheForTesting(): void {
  cache.clear();
  inflight.clear();
}
