import { classifyChatPathLinkTarget, resolveChatAbsPath, toWorkdirRel } from './chatPathCandidate';

export const SAFE_IMAGE_SRC_RE = /^(?:https?|xdt-image|xdt-file|cindy-media):\/\//i;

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
  if (!file || toWorkdirRel(workdir, file) === null) return null;
  parsed.searchParams.delete('baseDir');
  parsed.searchParams.set('baseDir', workdir);
  return parsed.toString();
}
