import path from 'node:path';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { MANAGED_WORKTREE_DIR_NAMES } from '../../shared/managedWorktreePaths';
import { isSameOrInside, isStrictlyInside } from '../git-snapshot/pathContainment';

import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';

const WALK_CONCURRENCY = 16;
const COMPARE_CHUNK_BYTES = 64 * 1024;
const SKIP_TOP = new Set(['.git', 'node_modules', ...MANAGED_WORKTREE_DIR_NAMES]);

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

function globSegmentToRegex(segment: string): RegExp {
  const escaped = segment
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]');
  return new RegExp(`^${escaped}$`);
}

function gitignoreSegmentToRegex(segment: string): RegExp {
  const escaped = segment
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '[^/]*')
    .replaceAll('?', '[^/]');
  return new RegExp(`^${escaped}$`);
}

type IncludeMatcher = (relpath: string) => boolean;

interface IncludeRuleMatcher {
  matches(relpath: string): boolean;
  canEnterDir(relDir: string): boolean;
}

function compileGlobDirPredicate(glob: string): (dirSegs: readonly string[]) => boolean {
  const segments = glob.split('/');
  const starStarIndex = segments.findIndex((segment) => segment.includes('**'));
  if (starStarIndex === 0) return () => true;
  if (starStarIndex > 0) {
    let afterChain = starStarIndex;
    while (afterChain < segments.length && segments[afterChain] === '**') {
      afterChain += 1;
    }
    const collapsesPrecedingSlash =
      segments[starStarIndex].startsWith('**') &&
      afterChain < segments.length &&
      segments[afterChain].startsWith('**');
    const prefixEnd = collapsesPrecedingSlash ? starStarIndex - 1 : starStarIndex;
    if (prefixEnd <= 0) return () => true;
    const prefixRegexes = segments.slice(0, prefixEnd).map(globSegmentToRegex);
    return (dirSegs) => {
      const checkLen = Math.min(dirSegs.length, prefixRegexes.length);
      for (let i = 0; i < checkLen; i += 1) {
        if (!prefixRegexes[i].test(dirSegs[i])) return false;
      }
      return true;
    };
  }
  const segRegexes = segments.map(globSegmentToRegex);
  return (dirSegs) => {
    if (dirSegs.length >= segRegexes.length) return false;
    for (let i = 0; i < dirSegs.length; i += 1) {
      if (!segRegexes[i].test(dirSegs[i])) return false;
    }
    return true;
  };
}

function createGlobRuleMatcher(patterns: readonly string[]): IncludeRuleMatcher {
  const regexes = patterns.map(globToRegex);
  const dirPredicates = patterns.map(compileGlobDirPredicate);
  return {
    matches(rel) {
      return regexes.some((re) => re.test(rel));
    },
    canEnterDir(relDir) {
      const dirSegs = relDir.split('/');
      return dirPredicates.some((predicate) => predicate(dirSegs));
    },
  };
}

function globMatcher(patterns: readonly string[]): IncludeMatcher {
  return createGlobRuleMatcher(patterns).matches;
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

function compileAnchoredGitignoreDirPredicate(
  pattern: string,
  ruleRegex: RegExp,
): (relDir: string, dirSegs: readonly string[]) => boolean {
  const segments = pattern.split('/');
  const starStarIndex = segments.indexOf('**');
  if (starStarIndex === 0) return () => true;
  const prefixRegexes = (
    starStarIndex > 0 ? segments.slice(0, starStarIndex) : segments
  ).map(gitignoreSegmentToRegex);
  return (relDir, dirSegs) => {
    if (ruleRegex.test(relDir)) return true;
    let prefix = '';
    for (let i = 0; i < dirSegs.length - 1; i += 1) {
      prefix = i === 0 ? dirSegs[i] : `${prefix}/${dirSegs[i]}`;
      if (ruleRegex.test(prefix)) return true;
    }
    if (starStarIndex > 0) {
      const checkLen = Math.min(dirSegs.length, prefixRegexes.length);
      for (let i = 0; i < checkLen; i += 1) {
        if (!prefixRegexes[i].test(dirSegs[i])) return false;
      }
      return true;
    }
    if (dirSegs.length >= prefixRegexes.length) return false;
    for (let i = 0; i < dirSegs.length; i += 1) {
      if (!prefixRegexes[i].test(dirSegs[i])) return false;
    }
    return true;
  };
}

function createGitignoreRuleMatcher(patterns: readonly string[]): IncludeRuleMatcher {
  const rules: { re: RegExp; negate: boolean; dirOnly: boolean }[] = [];
  const dirPredicates: Array<(relDir: string, dirSegs: readonly string[]) => boolean> = [];
  let enterAllDirs = false;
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
      if (contentsOnly) {
        rules.push({ re: /^.+$/, negate, dirOnly: false });
        if (!negate) enterAllDirs = true;
      }
      continue;
    }
    const re = gitignoreGlobToRegex(anchored ? p : `**/${p}`);
    rules.push({ re, negate, dirOnly });
    if (!negate) {
      if (!anchored) {
        enterAllDirs = true;
      } else {
        dirPredicates.push(compileAnchoredGitignoreDirPredicate(p, re));
      }
    }
  }
  return {
    matches(rel) {
      const segments = rel.split('/');
      const dirs = segments.slice(1).map((_, i) => segments.slice(0, i + 1).join('/'));
      let included = false;
      for (const rule of rules) {
        const hit = (!rule.dirOnly && rule.re.test(rel)) || dirs.some((dir) => rule.re.test(dir));
        if (hit) included = !rule.negate;
      }
      return included;
    },
    canEnterDir(relDir) {
      if (enterAllDirs) return true;
      if (dirPredicates.length === 0) return false;
      const dirSegs = relDir.split('/');
      return dirPredicates.some((predicate) => predicate(relDir, dirSegs));
    },
  };
}

function gitignoreMatcher(patterns: readonly string[]): IncludeMatcher {
  return createGitignoreRuleMatcher(patterns).matches;
}

const INCLUDE_FILES = [
  { name: '.xdtworktreeinclude', toRuleMatcher: createGlobRuleMatcher },
  { name: '.worktreeinclude', toRuleMatcher: createGitignoreRuleMatcher },
] as const;

async function readIncludeRuleMatcher(baseRepo: string): Promise<IncludeRuleMatcher | null> {
  const contents = await Promise.all(
    INCLUDE_FILES.map(async ({ name, toRuleMatcher }) => {
      try {
        const content = await fsPromises.readFile(path.join(baseRepo, name), 'utf8');
        const patterns = includeRuleLines(content);
        return patterns.length > 0 ? toRuleMatcher(patterns) : null;
      } catch {
        return null;
      }
    }),
  );
  const matchers = contents.filter((matcher): matcher is IncludeRuleMatcher => matcher !== null);
  if (matchers.length === 0) return null;
  if (matchers.length === 1) return matchers[0];
  return {
    matches(rel) {
      return matchers.some((matcher) => matcher.matches(rel));
    },
    canEnterDir(relDir) {
      return matchers.some((matcher) => matcher.canEnterDir(relDir));
    },
  };
}

function listAllFiles(baseRepo: string): string[] {
  const out: string[] = [];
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

async function listMatchingFilesAsync(
  rootDir: string,
  matcher: IncludeRuleMatcher,
): Promise<string[]> {
  const out: string[] = [];
  const queue: Array<{ absDir: string; relDir: string }> = [{ absDir: rootDir, relDir: '' }];
  let cursor = 0;

  async function worker(onEnqueued: () => void): Promise<void> {
    while (cursor < queue.length) {
      const { absDir, relDir } = queue[cursor++];
      let entries: fs.Dirent[];
      try {
        entries = await fsPromises.readdir(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      let pushed = false;
      for (const ent of entries) {
        if (relDir === '' && SKIP_TOP.has(ent.name)) continue;
        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          if (matcher.canEnterDir(childRel)) {
            queue.push({ absDir: path.join(absDir, ent.name), relDir: childRel });
            pushed = true;
          }
        } else if (ent.isFile() || ent.isSymbolicLink()) {
          if (matcher.matches(childRel)) {
            out.push(childRel);
          }
        }
      }
      if (pushed) onEnqueued();
    }
  }

  let running = 0;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const pump = () => {
      if (settled) return;
      while (running < WALK_CONCURRENCY && cursor < queue.length) {
        running += 1;
        void worker(pump).then(
          () => {
            running -= 1;
            if (cursor < queue.length) {
              pump();
            } else if (running === 0 && !settled) {
              settled = true;
              resolve();
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          },
        );
      }
      if (running === 0 && cursor >= queue.length && !settled) {
        settled = true;
        resolve();
      }
    };
    pump();
  });

  return out;
}

async function getTrackedFiles(baseRepo: string): Promise<Set<string>> {
  try {
    const { stdout } = await gitExec(['ls-files', '-z'], baseRepo, { maxBuffer: GIT_LISTING_MAX_BUFFER });
    return new Set(stdout.split('\0').filter(Boolean));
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

function foldSegment(segment: string): string {
  return segment.normalize('NFC').toLowerCase().toUpperCase();
}

function foldPath(relpath: string): string {
  return relpath.split('/').map(foldSegment).join('/');
}

function toAsciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function differsOnlyByAsciiCase(a: string, b: string): boolean {
  return a !== b && toAsciiLower(a) === toAsciiLower(b);
}

function flipAsciiCase(value: string): string {
  return value.replace(/[A-Za-z]/g, (ch) =>
    ch >= 'a' && ch <= 'z' ? ch.toUpperCase() : ch.toLowerCase(),
  );
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function pathsConflict(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

type TrackedConflictOutcome =
  | { kind: 'none' }
  | { kind: 'conflict' }
  | { kind: 'unknown'; error: Error };

type DiskPathResolution =
  | {
      kind: 'resolved';
      realPath: string;
      existingDepth: number;
      stoppedAtNonDir: boolean;
      deepestRealDir: string;
    }
  | { kind: 'unknown'; error: Error };

type DirCaseProbeOutcome =
  | { kind: 'insensitive' }
  | { kind: 'sensitive' }
  | { kind: 'unknown'; error: Error };

function createTrackedConflictChecker(
  root: string,
  tracked: Iterable<string>,
): (rel: string) => Promise<TrackedConflictOutcome> {
  const exactFiles = new Set<string>();
  const exactDirs = new Set<string>();
  const foldedFiles = new Map<string, string[]>();
  const foldedDirs = new Map<string, Set<string>>();

  for (const file of tracked) {
    if (!file || exactFiles.has(file)) continue;
    exactFiles.add(file);
    const fFile = foldPath(file);
    const fileBucket = foldedFiles.get(fFile);
    if (fileBucket) fileBucket.push(file);
    else foldedFiles.set(fFile, [file]);

    for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
      const dir = file.slice(0, end);
      if (exactDirs.has(dir)) continue;
      exactDirs.add(dir);
      const fDir = foldPath(dir);
      let dirBucket = foldedDirs.get(fDir);
      if (!dirBucket) {
        dirBucket = new Set<string>();
        foldedDirs.set(fDir, dirBucket);
      }
      dirBucket.add(dir);
    }
  }

  const hasExactConflict = (rel: string): boolean => {
    if (exactDirs.has(rel)) return true;
    for (let end = rel.length; end > 0; end = rel.lastIndexOf('/', end - 1)) {
      if (exactFiles.has(rel.slice(0, end))) return true;
    }
    return false;
  };

  const collectCandidates = (rel: string): string[] => {
    const candidates = new Set<string>();
    const underDir = foldedDirs.get(foldPath(rel));
    if (underDir) {
      for (const dir of underDir) candidates.add(dir);
    }
    for (let end = rel.length; end > 0; end = rel.lastIndexOf('/', end - 1)) {
      const matched = foldedFiles.get(foldPath(rel.slice(0, end)));
      if (matched) {
        for (const file of matched) candidates.add(file);
      }
    }
    return [...candidates];
  };

  const dirListingCache = new Map<string, string[]>();
  const sensitivityCache = new Map<string, DirCaseProbeOutcome>();

  const readDirCached = async (dir: string, forceRefresh = false): Promise<string[]> => {
    if (!forceRefresh) {
      const cached = dirListingCache.get(dir);
      if (cached) return cached;
    }
    const names = await fsPromises.readdir(dir);
    dirListingCache.set(dir, names);
    return names;
  };

  const resolveOnDisk = async (rel: string): Promise<DiskPathResolution> => {
    const segs = rel.split('/');
    const out: string[] = [];
    let dir = root;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      let names: string[];
      try {
        names = await readDirCached(dir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return {
            kind: 'resolved',
            realPath: [...out, ...segs.slice(i)].join('/'),
            existingDepth: i,
            stoppedAtNonDir: false,
            deepestRealDir: dir,
          };
        }
        return { kind: 'unknown', error: toError(err) };
      }

      let real: string | undefined = names.includes(seg) ? seg : undefined;
      let stat: fs.Stats | undefined;

      if (real === undefined) {
        try {
          stat = await fsPromises.lstat(path.join(dir, seg));
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            return {
              kind: 'resolved',
              realPath: [...out, ...segs.slice(i)].join('/'),
              existingDepth: i,
              stoppedAtNonDir: false,
              deepestRealDir: dir,
            };
          }
          return { kind: 'unknown', error: toError(err) };
        }
        try {
          names = await readDirCached(dir, true);
        } catch (err) {
          return { kind: 'unknown', error: toError(err) };
        }
        if (names.includes(seg)) {
          real = seg;
        } else {
          const foldedSeg = foldSegment(seg);
          const matches = names.filter((name) => foldSegment(name) === foldedSeg);
          if (matches.length !== 1) {
            return {
              kind: 'unknown',
              error: new Error(
                `Unable to resolve unique on-disk entry for "${seg}" in "${dir}" (matches: ${matches.length})`,
              ),
            };
          }
          real = matches[0];
        }
      }

      out.push(real);
      const nextAbs = path.join(dir, real);
      if (i < segs.length - 1) {
        if (stat === undefined) {
          try {
            stat = await fsPromises.lstat(nextAbs);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              return {
                kind: 'resolved',
                realPath: [...out.slice(0, -1), ...segs.slice(i)].join('/'),
                existingDepth: i,
                stoppedAtNonDir: false,
                deepestRealDir: dir,
              };
            }
            return { kind: 'unknown', error: toError(err) };
          }
        }
        if (!stat.isDirectory()) {
          return {
            kind: 'resolved',
            realPath: [...out, ...segs.slice(i + 1)].join('/'),
            existingDepth: i + 1,
            stoppedAtNonDir: true,
            deepestRealDir: dir,
          };
        }
        dir = nextAbs;
      }
    }
    return {
      kind: 'resolved',
      realPath: out.join('/'),
      existingDepth: segs.length,
      stoppedAtNonDir: false,
      deepestRealDir: dir,
    };
  };

  const probeDirCaseSensitivity = async (dir: string): Promise<DirCaseProbeOutcome> => {
    const cached = sensitivityCache.get(dir);
    if (cached) return cached;

    let names: string[];
    try {
      names = await readDirCached(dir);
    } catch (err) {
      const result: DirCaseProbeOutcome = { kind: 'unknown', error: toError(err) };
      sensitivityCache.set(dir, result);
      return result;
    }

    const seenAsciiLower = new Map<string, string>();
    for (const name of names) {
      const lower = toAsciiLower(name);
      const prev = seenAsciiLower.get(lower);
      if (prev !== undefined && prev !== name) {
        const result: DirCaseProbeOutcome = { kind: 'sensitive' };
        sensitivityCache.set(dir, result);
        return result;
      }
      seenAsciiLower.set(lower, name);
    }

    const nameSet = new Set(names);
    const ordered = nameSet.has('.git') ? ['.git', ...names.filter((n) => n !== '.git')] : names;
    let flipped: string | undefined;
    for (const name of ordered) {
      if (!/[A-Za-z]/.test(name)) continue;
      const candidate = flipAsciiCase(name);
      if (candidate !== name && !nameSet.has(candidate)) {
        flipped = candidate;
        break;
      }
    }

    if (!flipped) {
      const result: DirCaseProbeOutcome = {
        kind: 'unknown',
        error: new Error(`Unable to determine case sensitivity of directory "${dir}"`),
      };
      sensitivityCache.set(dir, result);
      return result;
    }

    try {
      await fsPromises.lstat(path.join(dir, flipped));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const result: DirCaseProbeOutcome =
        code === 'ENOENT'
          ? { kind: 'sensitive' }
          : { kind: 'unknown', error: toError(err) };
      sensitivityCache.set(dir, result);
      return result;
    }

    try {
      const refreshed = await readDirCached(dir, true);
      const result: DirCaseProbeOutcome = refreshed.includes(flipped)
        ? { kind: 'sensitive' }
        : { kind: 'insensitive' };
      sensitivityCache.set(dir, result);
      return result;
    } catch (err) {
      const result: DirCaseProbeOutcome = { kind: 'unknown', error: toError(err) };
      sensitivityCache.set(dir, result);
      return result;
    }
  };

  return async (rel: string): Promise<TrackedConflictOutcome> => {
    if (exactFiles.size === 0) return { kind: 'none' };
    if (hasExactConflict(rel)) return { kind: 'conflict' };

    const candidates = collectCandidates(rel);
    if (candidates.length === 0) return { kind: 'none' };

    const relRes = await resolveOnDisk(rel);
    if (relRes.kind === 'unknown') return relRes;

    let firstUnknown: { kind: 'unknown'; error: Error } | undefined;
    for (const cand of candidates) {
      const candRes = await resolveOnDisk(cand);
      if (candRes.kind === 'unknown') {
        firstUnknown ??= candRes;
        continue;
      }

      if (pathsConflict(relRes.realPath, candRes.realPath)) {
        return { kind: 'conflict' };
      }

      const relSegs = relRes.realPath.split('/');
      const candSegs = candRes.realPath.split('/');
      const minLen = Math.min(relSegs.length, candSegs.length);
      let firstDiff = -1;
      for (let i = 0; i < minLen; i += 1) {
        if (relSegs[i] !== candSegs[i]) {
          firstDiff = i;
          break;
        }
      }
      if (firstDiff < 0) return { kind: 'conflict' };

      if (relRes.existingDepth > firstDiff || candRes.existingDepth > firstDiff) {
        continue;
      }
      if (relRes.stoppedAtNonDir || candRes.stoppedAtNonDir) {
        continue;
      }

      const probe = await probeDirCaseSensitivity(relRes.deepestRealDir);
      if (probe.kind === 'sensitive') continue;
      if (probe.kind === 'unknown') {
        firstUnknown ??= probe;
        continue;
      }

      let asciiOnly = true;
      for (let i = firstDiff; i < minLen; i += 1) {
        if (relSegs[i] === candSegs[i]) continue;
        if (!differsOnlyByAsciiCase(relSegs[i], candSegs[i])) {
          asciiOnly = false;
          break;
        }
      }
      if (asciiOnly) return { kind: 'conflict' };
      firstUnknown ??= {
        kind: 'unknown',
        error: new Error(
          `Cannot determine non-ASCII case conflict for "${relRes.realPath}" against tracked "${candRes.realPath}"`,
        ),
      };
    }

    return firstUnknown ?? { kind: 'none' };
  };
}

function combineTrackedConflictCheckers(
  checkBase: (rel: string) => Promise<TrackedConflictOutcome>,
  checkDest: (rel: string) => Promise<TrackedConflictOutcome>,
): (rel: string) => Promise<TrackedConflictOutcome> {
  return async (rel: string): Promise<TrackedConflictOutcome> => {
    const baseOutcome = await checkBase(rel);
    if (baseOutcome.kind === 'conflict') return baseOutcome;
    const destOutcome = await checkDest(rel);
    if (destOutcome.kind === 'conflict') return destOutcome;
    if (baseOutcome.kind === 'unknown') return baseOutcome;
    if (destOutcome.kind === 'unknown') return destOutcome;
    return { kind: 'none' };
  };
}

export async function copyWorktreeIncludeFiles(
  baseRepo: string,
  destRoot: string,
  patterns: readonly string[],
  options: CopyWorktreeIncludeOptions = {},
): Promise<IncludeFileResult[]> {
  if (patterns.length === 0) return [];
  return copyMatchedFiles(baseRepo, destRoot, createGlobRuleMatcher(patterns), options);
}

async function landsInsideAsync(realRoot: string | null, destAbs: string): Promise<boolean> {
  if (!realRoot) return false;
  let probe = destAbs;
  for (;;) {
    try {
      await fsPromises.lstat(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
  try {
    const real = await fsPromises.realpath(probe);
    return isSameOrInside(realRoot, real);
  } catch {
    return false;
  }
}

async function copyMatchedFiles(
  baseRepo: string,
  destRoot: string,
  matcher: IncludeRuleMatcher,
  options: CopyWorktreeIncludeOptions,
): Promise<IncludeFileResult[]> {
  const matched = await listMatchingFilesAsync(baseRepo, matcher);
  if (matched.length === 0) return [];

  const [trackedInBase, trackedInDestHead, realDestRoot] = await Promise.all([
    getTrackedFiles(baseRepo),
    getHeadTreeFiles(destRoot),
    fsPromises.realpath(destRoot).catch(() => null),
  ]);
  const checkTrackedConflict = combineTrackedConflictCheckers(
    createTrackedConflictChecker(baseRepo, trackedInBase),
    createTrackedConflictChecker(destRoot, trackedInDestHead),
  );
  const destRootResolved = path.resolve(destRoot);
  const results: IncludeFileResult[] = [];

  for (const rel of matched) {
    const srcAbs = path.join(baseRepo, rel);
    const destAbs = path.join(destRoot, rel);

    const normalizedDest = path.resolve(destAbs);
    if (!isStrictlyInside(destRootResolved, normalizedDest)) {
      results.push({ relpath: rel, status: 'skipped-outside' });
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = await fsPromises.lstat(srcAbs);
    } catch {
      results.push({ relpath: rel, status: 'skipped-not-exist' });
      continue;
    }

    const trackedConflict = await checkTrackedConflict(rel);
    if (trackedConflict.kind === 'conflict') {
      results.push({ relpath: rel, status: 'skipped-tracked' });
      continue;
    }
    if (trackedConflict.kind === 'unknown') {
      results.push({
        relpath: rel,
        status: 'failed',
        error: trackedConflict.error.message,
      });
      continue;
    }

    if (!(await landsInsideAsync(realDestRoot, destAbs))) {
      results.push({ relpath: rel, status: 'skipped-outside' });
      continue;
    }

    const assertWrite = options.assertWriteAllowed;
    assertWrite?.();
    let failedError: unknown;
    let didFail = false;
    const runFsStep = async <T>(step: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await step();
      } catch (err) {
        failedError = err;
        didFail = true;
        return undefined;
      }
    };
    const pushFailed = (): void => {
      results.push({
        relpath: rel,
        status: 'failed',
        error: failedError instanceof Error ? failedError.message : String(failedError),
      });
    };

    const noOverwrite = options.overwriteExisting === false;
    if (noOverwrite) {
      let exists = false;
      await runFsStep(async () => {
        try {
          await fsPromises.lstat(destAbs);
          exists = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      });
      if (didFail) {
        pushFailed();
        continue;
      }
      if (exists) {
        results.push({ relpath: rel, status: 'skipped-existing' });
        continue;
      }
    }

    if (stat.isSymbolicLink()) {
      const link = await runFsStep(() => fsPromises.readlink(srcAbs));
      if (didFail || link === undefined) {
        pushFailed();
        continue;
      }
      assertWrite?.();
      await runFsStep(() => fsPromises.mkdir(path.dirname(destAbs), { recursive: true }));
      if (didFail) {
        pushFailed();
        continue;
      }
      if (!noOverwrite) {
        assertWrite?.();
        await fsPromises.unlink(destAbs).catch(() => undefined);
      }
      assertWrite?.();
      await runFsStep(() => fsPromises.symlink(link, destAbs));
      if (didFail) {
        if (noOverwrite && (failedError as NodeJS.ErrnoException)?.code === 'EEXIST') {
          results.push({ relpath: rel, status: 'skipped-existing' });
          continue;
        }
        pushFailed();
        continue;
      }
      results.push({ relpath: rel, status: 'copied-symlink' });
    } else if (stat.isFile()) {
      assertWrite?.();
      await runFsStep(() => fsPromises.mkdir(path.dirname(destAbs), { recursive: true }));
      if (didFail) {
        pushFailed();
        continue;
      }
      assertWrite?.();
      await runFsStep(() =>
        noOverwrite
          ? fsPromises.copyFile(srcAbs, destAbs, fs.constants.COPYFILE_EXCL)
          : fsPromises.copyFile(srcAbs, destAbs),
      );
      if (didFail) {
        if (noOverwrite && (failedError as NodeJS.ErrnoException)?.code === 'EEXIST') {
          results.push({ relpath: rel, status: 'skipped-existing' });
          continue;
        }
        pushFailed();
        continue;
      }
      results.push({ relpath: rel, status: 'copied' });
    } else {
      results.push({ relpath: rel, status: 'skipped-not-exist' });
    }
  }

  return results;
}

async function readChunkFull(handle: FileHandle, buffer: Buffer, position: number): Promise<number> {
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled;
}

async function filesEqualAsync(srcAbs: string, destAbs: string): Promise<boolean> {
  const srcHandle = await fsPromises.open(srcAbs, 'r');
  let destHandle: FileHandle | undefined;
  try {
    destHandle = await fsPromises.open(destAbs, 'r');
    const srcBuf = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    const destBuf = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const [srcLen, destLen] = await Promise.all([
        readChunkFull(srcHandle, srcBuf, position),
        readChunkFull(destHandle, destBuf, position),
      ]);
      if (srcLen !== destLen) return false;
      if (srcLen === 0) return true;
      if (Buffer.compare(srcBuf.subarray(0, srcLen), destBuf.subarray(0, destLen)) !== 0) {
        return false;
      }
      position += srcLen;
    }
  } finally {
    await Promise.all([
      srcHandle.close().catch(() => undefined),
      destHandle?.close().catch(() => undefined),
    ]);
  }
}

export async function listChangedWorktreeIncludeFiles(
  baseRepo: string,
  destRoot: string,
): Promise<ChangedIncludeFile[]> {
  const matcher = await readIncludeRuleMatcher(baseRepo);
  if (!matcher) return [];

  const [trackedInBase, trackedInDest, trackedInDestHead, srcFiles, destFiles] = await Promise.all([
    getTrackedFiles(baseRepo),
    getTrackedFiles(destRoot),
    getHeadTreeFiles(destRoot),
    listMatchingFilesAsync(baseRepo, matcher),
    listMatchingFilesAsync(destRoot, matcher),
  ]);
  const checkDestTracked = createTrackedConflictChecker(destRoot, [
    ...trackedInDest,
    ...trackedInDestHead,
  ]);
  const checkTrackedConflict = combineTrackedConflictCheckers(
    createTrackedConflictChecker(baseRepo, trackedInBase),
    checkDestTracked,
  );
  const changed: ChangedIncludeFile[] = [];
  const destRootResolved = path.resolve(destRoot);

  for (const rel of srcFiles) {
    const trackedConflict = await checkTrackedConflict(rel);
    if (trackedConflict.kind === 'conflict') continue;
    if (trackedConflict.kind === 'unknown') throw trackedConflict.error;

    const srcAbs = path.join(baseRepo, rel);
    const destAbs = path.join(destRoot, rel);
    const normalizedDest = path.resolve(destAbs);
    if (!isStrictlyInside(destRootResolved, normalizedDest)) {
      changed.push({ relpath: rel, reason: 'outside' });
      continue;
    }

    let srcStat: fs.Stats;
    let destStat: fs.Stats;
    try {
      srcStat = await fsPromises.lstat(srcAbs);
    } catch {
      continue;
    }
    try {
      destStat = await fsPromises.lstat(destAbs);
    } catch {
      changed.push({ relpath: rel, reason: 'missing' });
      continue;
    }

    if (srcStat.isSymbolicLink()) {
      if (!destStat.isSymbolicLink()) {
        changed.push({ relpath: rel, reason: 'type-mismatch' });
        continue;
      }
      const [srcLink, destLink] = await Promise.all([
        fsPromises.readlink(srcAbs),
        fsPromises.readlink(destAbs),
      ]);
      if (srcLink !== destLink) {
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
    if (!(await filesEqualAsync(srcAbs, destAbs))) {
      changed.push({ relpath: rel, reason: 'content-differs' });
    }
  }

  const srcSet = new Set(srcFiles);
  for (const rel of destFiles) {
    if (srcSet.has(rel)) continue;
    const destConflict = await checkDestTracked(rel);
    if (destConflict.kind === 'conflict') continue;
    if (destConflict.kind === 'unknown') throw destConflict.error;

    let destStat: fs.Stats;
    try {
      destStat = await fsPromises.lstat(path.join(destRoot, rel));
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
  const matcher = await readIncludeRuleMatcher(baseRepo);
  if (!matcher) return [];
  return copyMatchedFiles(baseRepo, destRoot, matcher, options);
}

export const _internal = { globToRegex, listAllFiles, gitignoreMatcher };
