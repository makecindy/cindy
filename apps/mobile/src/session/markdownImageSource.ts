import { classifyChatPathLinkTarget, resolveChatAbsPath, toWorkdirRel } from './chatPathCandidate';

export const SAFE_IMAGE_SRC_RE = /^(?:https?|xdt-image|xdt-file|cindy-media):\/\//i;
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

function decodePercentEncodedPathForWorkdirMatch(
  rawPath: string,
  windowsStyle: boolean,
): string | null {
  if (!rawPath || !rawPath.includes('%')) return null;
  if (UNSAFE_PREFIX_RE.test(rawPath)) return null;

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
      (windowsStyle && /[. ]$/.test(decodedSeg))
    ) {
      return null;
    }
    parts[i] = decodedSeg;
    changed = true;
  }

  if (!changed) return null;
  const candidate = parts.join('');
  if (UNSAFE_PREFIX_RE.test(candidate)) return null;
  return candidate;
}

function isWithinWorkdirOrPercentEncodedFallback(workdir: string, filePath: string): boolean {
  if (toWorkdirRel(workdir, filePath) !== null) return true;
  const decoded = decodePercentEncodedPathForWorkdirMatch(filePath, WIN_ABS_RE.test(workdir));
  return decoded !== null && toWorkdirRel(workdir, decoded) !== null;
}

export function isMobileMarkdownImageDirectUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function normalizeImageUrlScheme(url: string): string {
  return url.replace(/^(https?|xdt-image|xdt-file|cindy-media):\/\//i, (matched) => matched.toLowerCase());
}

export function mobileMarkdownImageUrlForWorkdir(
  url: string,
  workdir?: string,
  cacheKey?: string,
  remoteHostId?: string,
  sessionId?: string,
): string | null {
  if (SAFE_IMAGE_SRC_RE.test(url)) {
    const normalized = normalizeImageUrlScheme(url);
    if (!normalized.startsWith('xdt-file://')) return normalized;
    try {
      const parsed = new URL(normalized);
      if (!parsed.searchParams.get('path')) return null;
      parsed.searchParams.delete('v');
      if (remoteHostId) {
        if (!workdir || !sessionId) return null;
        parsed.searchParams.delete('sessionId');
        parsed.searchParams.delete('remoteHostId');
        parsed.searchParams.delete('workdir');
        parsed.searchParams.set('sessionId', sessionId);
        parsed.searchParams.set('remoteHostId', remoteHostId);
        parsed.searchParams.set('workdir', workdir);
      } else {
        parsed.searchParams.delete('sessionId');
        parsed.searchParams.delete('remoteHostId');
        parsed.searchParams.delete('workdir');
      }
      if (cacheKey) parsed.searchParams.set('v', cacheKey);
      return parsed.toString();
    } catch {
      return null;
    }
  }
  if (!workdir || !classifyChatPathLinkTarget(url)) return null;
  const absPath = resolveChatAbsPath(url, workdir);
  const base = `xdt-file://open?path=${encodeURIComponent(absPath)}`;
  if (remoteHostId && !sessionId) return null;
  const sshContext = remoteHostId && sessionId
    ? `&sessionId=${encodeURIComponent(sessionId)}&remoteHostId=${encodeURIComponent(remoteHostId)}&workdir=${encodeURIComponent(workdir)}`
    : '';
  const version = cacheKey ? `&v=${encodeURIComponent(cacheKey)}` : '';
  return `${base}${sshContext}${version}`;
}

export function mobileMarkdownManagedImagePreviewUrl(
  url: string, workdir?: string, cacheKey?: string, remoteHostId?: string, sessionId?: string,
): string | null {
  const resolved = mobileMarkdownImageUrlForWorkdir(url, workdir, cacheKey, remoteHostId, sessionId);
  if (!resolved || isMobileMarkdownImageDirectUrl(resolved)) return null;
  if (!resolved.startsWith('xdt-file://')) return resolved;
  if (!workdir) return null;
  const parsed = new URL(resolved);
  const file = parsed.searchParams.get('path');
  if (!file || !isWithinWorkdirOrPercentEncodedFallback(workdir, file)) return null;
  parsed.searchParams.delete('baseDir');
  parsed.searchParams.set('baseDir', workdir);
  return parsed.toString();
}
