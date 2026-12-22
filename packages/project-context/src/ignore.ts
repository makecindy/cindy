import fs from 'node:fs';
import path from 'node:path';
import ignoreModule from 'ignore';
import type { Ignore } from 'ignore';

const ignore = ignoreModule as unknown as () => Ignore;

const BUILTIN_IGNORE: string[] = [
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.git',
  '.next',
  '.turbo',
  '.cache',
  '*.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  '*.min.js',
  '*.min.css',
  '*.snap',
  '*.map',
  '.cindy',
  '.xdmaker',
];

const LARGE_FILE_BYTES = 500 * 1024;

export interface IgnoreFilter {
  isIgnored(relPath: string): boolean;
  isTooLarge(absPath: string): boolean;
}

export function buildIgnoreFilter(
  repoRoot: string,
  configIgnore: string[] | undefined,
): IgnoreFilter {
  const ig: Ignore = ignore();
  ig.add(BUILTIN_IGNORE);

  const gitignorePath = path.join(repoRoot, '.gitignore');
  if (fs.existsSync(gitignorePath)) {
    ig.add(fs.readFileSync(gitignorePath, 'utf8'));
  }

  if (configIgnore && configIgnore.length > 0) {
    ig.add(configIgnore);
  }

  return {
    isIgnored(relPath: string): boolean {
      const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!normalized) return false;
      return ig.ignores(normalized);
    },
    isTooLarge(absPath: string): boolean {
      try {
        const stat = fs.statSync(absPath);
        return stat.isFile() && stat.size > LARGE_FILE_BYTES;
      } catch {
        return false;
      }
    },
  };
}
