import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const UNSAFE_PREFIX_RE = /^[\\/]{2}|^[\\/]\?\?[\\/]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function decodeSegmentPercentSequences(segment: string): string {
  return segment.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

export function decodePercentEncodedFallbackPath(
  rawPath: string,
  pathStyle: 'posix' | 'win32' | 'native' = 'native',
): string | null {
  if (!rawPath || !rawPath.includes('%')) return null;
  if (UNSAFE_PREFIX_RE.test(rawPath)) return null;

  const isWin = pathStyle === 'win32' || (pathStyle === 'native' && process.platform === 'win32');
  const p = pathStyle === 'posix' ? path.posix : pathStyle === 'win32' ? path.win32 : path;

  const isRawAbsolute = pathStyle === 'posix'
    ? rawPath.startsWith('/')
    : rawPath.startsWith('/') || WIN_ABS_RE.test(rawPath);
  if (!isRawAbsolute) return null;

  const parts = rawPath.split(/([\\/])/);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    if (!seg || !seg.includes('%')) continue;
    const decodedSeg = decodeSegmentPercentSequences(seg);
    if (decodedSeg === seg) continue;
    if (
      /[\\/]/.test(decodedSeg) ||
      CONTROL_CHAR_RE.test(decodedSeg) ||
      decodedSeg === '.' ||
      decodedSeg === '..' ||
      (decodedSeg.includes(':') && !seg.includes(':')) ||
      (decodedSeg === '?' && seg !== '?') ||
      (isWin && /[. ]$/.test(decodedSeg))
    ) {
      return null;
    }
    parts[i] = decodedSeg;
    changed = true;
  }

  if (!changed) return null;

  const candidate = parts.join('');
  if (UNSAFE_PREFIX_RE.test(candidate)) return null;

  const isCandidateAbsolute = pathStyle === 'posix'
    ? candidate.startsWith('/')
    : candidate.startsWith('/') || WIN_ABS_RE.test(candidate);
  if (!isCandidateAbsolute) return null;

  const resolved = p.resolve(candidate);
  const normalized = p.normalize(candidate);
  const eq = isWin
    ? resolved.toLowerCase() === normalized.toLowerCase()
    : resolved === normalized;
  if (!eq || UNSAFE_PREFIX_RE.test(resolved)) return null;

  return resolved;
}

export type RealpathFallbackResult =
  | { ok: true; absPath: string; realPath: string; usedFallback: boolean }
  | { ok: false; reason: 'denied' | 'invalid' | 'error'; error?: unknown };

export interface RealpathFallbackOptions {
  allowFallback?: boolean;
  isAllowed?: (candidate: string) => boolean;
  validateFallback?: (candidate: string) => boolean;
  realpathFn?: (target: string) => Promise<string>;
}

export async function resolveRealpathWithPercentFallback(
  absPath: string,
  opts: RealpathFallbackOptions = {},
): Promise<RealpathFallbackResult> {
  const realpathFn = opts.realpathFn ?? fs.realpath;
  if (opts.isAllowed && !opts.isAllowed(absPath)) {
    return { ok: false, reason: 'denied' };
  }
  try {
    const realPath = await realpathFn(absPath);
    return { ok: true, absPath, realPath, usedFallback: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const fallback =
      opts.allowFallback !== false && (code === 'ENOENT' || code === 'ENOTDIR')
        ? decodePercentEncodedFallbackPath(absPath)
        : null;
    if (!fallback) {
      return { ok: false, reason: 'error', error };
    }
    if (opts.validateFallback && !opts.validateFallback(fallback)) {
      return { ok: false, reason: 'invalid' };
    }
    if (opts.isAllowed && !opts.isAllowed(fallback)) {
      return { ok: false, reason: 'denied' };
    }
    try {
      const realPath = await realpathFn(fallback);
      return { ok: true, absPath: fallback, realPath, usedFallback: true };
    } catch (fallbackError) {
      return { ok: false, reason: 'error', error: fallbackError };
    }
  }
}

export type ExistingLocalPathFallbackResult =
  | { ok: true; absPath: string; usedFallback: boolean }
  | { ok: false; reason: 'denied' | 'invalid' | 'missing' };

export interface ExistingLocalPathFallbackOptions {
  allowFallback: boolean;
  isAllowed: (candidate: string) => boolean;
  exists: (candidate: string) => boolean;
  validateFallback?: (candidate: string) => boolean;
}

export function resolveExistingLocalPathWithPercentFallback(
  absPath: string,
  opts: ExistingLocalPathFallbackOptions,
): ExistingLocalPathFallbackResult {
  if (!opts.isAllowed(absPath)) {
    return { ok: false, reason: 'denied' };
  }
  if (opts.exists(absPath)) {
    return { ok: true, absPath, usedFallback: false };
  }
  if (opts.allowFallback) {
    const fallback = decodePercentEncodedFallbackPath(absPath);
    if (fallback) {
      if (opts.validateFallback && !opts.validateFallback(fallback)) {
        return { ok: false, reason: 'invalid' };
      }
      if (!opts.isAllowed(fallback)) {
        return { ok: false, reason: 'denied' };
      }
      if (opts.exists(fallback)) {
        return { ok: true, absPath: fallback, usedFallback: true };
      }
    }
  }
  return { ok: false, reason: 'missing' };
}
