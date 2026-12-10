import path from 'node:path';
import fs from 'node:fs';
import { MANAGED_WORKTREE_DIR_NAMES } from '../../shared/managedWorktreePaths';

import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';

export type IncludeFileStatus =
  | 'skipped-not-exist'
  | 'skipped-tracked'
  | 'skipped-existing'
  | 'skipped-outside'
  | 'copied'
  | 'copied-symlink'
  | 'failed';

export interface CopyWorktreeIncludeOptions {
  overwriteExisting?: boolean;
  assertWriteAllowed?: () => void;
}

export interface IncludeFileResult {
  relpath: string;
  status: IncludeFileStatus;
  error?: string;
}

export interface ChangedIncludeFile {
  relpath: string;
  reason:
    | 'missing'
    | 'type-mismatch'
    | 'content-differs'
    | 'symlink-differs'
    | 'outside'
    | 'dest-only';
}

export function parseWorktreeIncludePatterns(content: string): string[] {
  return [...new Set(includeRuleLines(content))];
}

function includeRuleLines(content: string): string[] {
  if (!content) return [];
  return content
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter((line) => line && !line.startsWith('#'));
}

function globToRegex(glob: string): RegExp {
  const PH_LEADING = '\u0000DSL\u0000';
  const PH_TRAILING = '\u0000DST\u0000';
  const PH_BARE = '\u0000DSB\u0000';
  let p = glob;
  p = p.replace(/\/\*\*/g, PH_TRAILING);
  p = p.replace(/\*\*\//g, PH_LEADING);
  p = p.replace(/\*\*/g, PH_BARE);
  p = p.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  p = p.replaceAll('*', '[^/]*');
  p = p.replaceAll('?', '[^/]');
  p = p.replaceAll(PH_LEADING, '(?:.*\\/)?');
  p = p.replaceAll(PH_TRAILING, '(?:\\/.*)?');
  p = p.replaceAll(PH_BARE, '.*');
  return new RegExp(`^${p}$`);
}

type IncludeMatcher = (relpath: string) => boolean;

function globMatcher(patterns: readonly string[]): IncludeMatcher {
  const regexes = patterns.map(globToRegex);
  return (rel) => regexes.some((re) => re.test(rel));
}

function gitignoreGlobToRegex(glob: string): RegExp {
  const segments = glob.split('/');
  let out = '';
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === '**') {
      out += last ? '.*' : '(?:.*\\/)?';
      return;
    }
    out += segment
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*+/g, '[^/]*')
      .replaceAll('?', '[^/]');
    if (!last) out += '\\/';
  });
  return new RegExp(`^${out}$`);
}

function gitignoreMatcher(patterns: readonly string[]): IncludeMatcher {
  const rules: { re: RegExp; negate: boolean; dirOnly: boolean }[] = [];
  for (const raw of patterns) {
    const negate = raw.startsWith('!');
    let p = negate ? raw.slice(1) : raw;
    const contentsOnly = p.endsWith('/**');
    if (contentsOnly) p = p.slice(0, -3);
    const dirOnly = contentsOnly || p.endsWith('/');
    if (p.endsWith('/')) p = p.slice(0, -1);
    const anchored = contentsOnly || p.includes('/');
    if (p.startsWith('/')) p = p.slice(1);
    if (!p) {
      if (contentsOnly) rules.push({ re: /^.+$/, negate, dirOnly: false });
      continue;
    }
    rules.push({ re: gitignoreGlobToRegex(anchored ? p : `**/${p}`), negate, dirOnly });
  }
  return (rel) => {
    const segments = rel.split('/');
    const dirs = segments.slice(1).map((_, i) => segments.slice(0, i + 1).join('/'));
    let included = false;
    for (const rule of rules) {
      const hit = (!rule.dirOnly && rule.re.test(rel)) || dirs.some((dir) => rule.re.test(dir));
      if (hit) included = !rule.negate;
    }
    return included;
  };
}

const INCLUDE_FILES = [
  { name: '.xdtworktreeinclude', toMatcher: globMatcher },
  { name: '.worktreeinclude', toMatcher: gitignoreMatcher },
] as const;

function readIncludeMatcher(baseRepo: string): IncludeMatcher | null {
  const matchers: IncludeMatcher[] = [];
  for (const { name, toMatcher } of INCLUDE_FILES) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(baseRepo, name), 'utf8');
    } catch {
      continue;
    }
    const patterns = includeRuleLines(content);
    if (patterns.length > 0) matchers.push(toMatcher(patterns));
  }
  if (matchers.length === 0) return null;
  return (rel) => matchers.some((matches) => matches(rel));
}

function listAllFiles(baseRepo: string): string[] {
  const out: string[] = [];
  const SKIP_TOP = new Set(['.git', 'node_modules', ...MANAGED_WORKTREE_DIR_NAMES]);
  function walk(absDir: string, relDir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (relDir === '' && SKIP_TOP.has(ent.name)) continue;
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const childAbs = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        walk(childAbs, childRel);
      } else if (ent.isFile() || ent.isSymbolicLink()) {
        out.push(childRel);
      }
    }
  }
  walk(baseRepo, '');
  return out;
}

async function getTrackedFiles(baseRepo: string): Promise<Set<string>> {
  try {
    const { stdout } = await gitExec(['ls-files'], baseRepo, { maxBuffer: GIT_LISTING_MAX_BUFFER });
    const set = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) set.add(trimmed);
    }
    return set;
  } catch {
    return new Set<string>();
  }
}

async function getHeadTreeFiles(root: string): Promise<Set<string>> {
  try {
    const { stdout } = await gitExec(['ls-tree', '-r', '-z', '--name-only', 'HEAD'], root, { maxBuffer: GIT_LISTING_MAX_BUFFER });
    return new Set(stdout.split('\0').filter(Boolean));
  } catch {
    return new Set<string>();
  }
}

function trackedPathConflict(tracked: Iterable<string>): (rel: string) => boolean {
  const files = new Set(tracked);
  const dirs = new Set<string>();
  for (const file of files) {
    for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
      dirs.add(file.slice(0, end));
    }
  }
  return (rel) => {
    if (dirs.has(rel)) return true;
    for (let end = rel.length; end > 0; end = rel.lastIndexOf('/', end - 1)) {
      if (files.has(rel.slice(0, end))) return true;
    }
    return false;
  };
}

export async function copyWorktreeIncludeFiles(
  baseRepo: string,
  destRoot: string,
  patterns: readonly string[],
  options: CopyWorktreeIncludeOptions = {},
): Promise<IncludeFileResult[]> {
  if (patterns.length === 0) return [];
  return copyMatchedFiles(baseRepo, destRoot, globMatcher(patterns), options);
}

function landsInside(destRoot: string, destAbs: string): boolean {
  let probe = destAbs;
  for (;;) {
    try {
      fs.lstatSync(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
  try {
    const realRoot = fs.realpathSync(destRoot);
    const real = fs.realpathSync(probe);
    return real === realRoot || real.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

async function copyMatchedFiles(
  baseRepo: string,
  destRoot: string,
  matches: IncludeMatcher,
  options: CopyWorktreeIncludeOptions,
): Promise<IncludeFileResult[]> {
  const matched = listAllFiles(baseRepo).filter(matches);
  if (matched.length === 0) return [];

  const [trackedInBase, trackedInDestHead] = await Promise.all([
    getTrackedFiles(baseRepo),
    getHeadTreeFiles(destRoot),
  ]);
  const conflictsWithTracked = trackedPathConflict([...trackedInBase, ...trackedInDestHead]);
  const results: IncludeFileResult[] = [];

  for (const rel of matched) {
    const srcAbs = path.join(baseRepo, rel);
    const destAbs = path.join(destRoot, rel);

    const normalizedDest = path.resolve(destAbs);
    if (!normalizedDest.startsWith(path.resolve(destRoot) + path.sep)) {
      results.push({ relpath: rel, status: 'skipped-outside' });
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(srcAbs);
    } catch {
      results.push({ relpath: rel, status: 'skipped-not-exist' });
      continue;
    }

    if (conflictsWithTracked(rel)) {
      results.push({ relpath: rel, status: 'skipped-tracked' });
      continue;
    }

    if (!landsInside(destRoot, destAbs)) {
      results.push({ relpath: rel, status: 'skipped-outside' });
      continue;
    }

    options.assertWriteAllowed?.();
    try {
      if (options.overwriteExisting === false) {
        try {
          fs.lstatSync(destAbs);
          results.push({ relpath: rel, status: 'skipped-existing' });
          continue;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(srcAbs);
        try { fs.unlinkSync(destAbs); } catch { }
        fs.symlinkSync(link, destAbs);
        results.push({ relpath: rel, status: 'copied-symlink' });
      } else if (stat.isFile()) {
        fs.copyFileSync(srcAbs, destAbs);
        results.push({ relpath: rel, status: 'copied' });
      } else {
        results.push({ relpath: rel, status: 'skipped-not-exist' });
      }
    } catch (err) {
      results.push({
        relpath: rel,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

export async function listChangedWorktreeIncludeFiles(
  baseRepo: string,
  destRoot: string,
): Promise<ChangedIncludeFile[]> {
  const matches = readIncludeMatcher(baseRepo);
  if (!matches) return [];

  const [trackedInBase, trackedInDest] = await Promise.all([
    getTrackedFiles(baseRepo),
    getTrackedFiles(destRoot),
  ]);
  const conflictsWithTracked = trackedPathConflict([...trackedInBase, ...trackedInDest]);
  const changed: ChangedIncludeFile[] = [];
  const destRootResolved = path.resolve(destRoot);
  const srcFiles = listAllFiles(baseRepo);

  for (const rel of srcFiles) {
    if (!matches(rel)) continue;
    if (conflictsWithTracked(rel)) continue;

    const srcAbs = path.join(baseRepo, rel);
    const destAbs = path.join(destRoot, rel);
    const normalizedDest = path.resolve(destAbs);
    if (!normalizedDest.startsWith(destRootResolved + path.sep)) {
      changed.push({ relpath: rel, reason: 'outside' });
      continue;
    }

    let srcStat: fs.Stats;
    let destStat: fs.Stats;
    try {
      srcStat = fs.lstatSync(srcAbs);
    } catch {
      continue;
    }
    try {
      destStat = fs.lstatSync(destAbs);
    } catch {
      changed.push({ relpath: rel, reason: 'missing' });
      continue;
    }

    if (srcStat.isSymbolicLink()) {
      if (!destStat.isSymbolicLink()) {
        changed.push({ relpath: rel, reason: 'type-mismatch' });
        continue;
      }
      if (fs.readlinkSync(srcAbs) !== fs.readlinkSync(destAbs)) {
        changed.push({ relpath: rel, reason: 'symlink-differs' });
      }
      continue;
    }

    if (!srcStat.isFile()) continue;
    if (!destStat.isFile()) {
      changed.push({ relpath: rel, reason: 'type-mismatch' });
      continue;
    }
    if (srcStat.size !== destStat.size) {
      changed.push({ relpath: rel, reason: 'content-differs' });
      continue;
    }
    const srcContent = fs.readFileSync(srcAbs);
    const destContent = fs.readFileSync(destAbs);
    if (!srcContent.equals(destContent)) {
      changed.push({ relpath: rel, reason: 'content-differs' });
    }
  }

  const srcSet = new Set(srcFiles);
  for (const rel of listAllFiles(destRoot)) {
    if (srcSet.has(rel)) continue;
    if (!matches(rel)) continue;
    if (trackedInDest.has(rel)) continue;

    let destStat: fs.Stats;
    try {
      destStat = fs.lstatSync(path.join(destRoot, rel));
    } catch {
      continue;
    }
    if (!destStat.isFile() && !destStat.isSymbolicLink()) continue;
    changed.push({ relpath: rel, reason: 'dest-only' });
  }

  return changed;
}

export async function applyWorktreeIncludeFile(
  baseRepo: string,
  destRoot: string,
  options: CopyWorktreeIncludeOptions = {},
): Promise<IncludeFileResult[]> {
  const matches = readIncludeMatcher(baseRepo);
  if (!matches) return [];
  return copyMatchedFiles(baseRepo, destRoot, matches, options);
}

export const _internal = { globToRegex, listAllFiles, gitignoreMatcher };
