const SEARCH_URL_TEMPLATE = 'https://www.google.com/search?q=';

const KNOWN_SCHEMES = ['http://', 'https://', 'about:', 'file://', 'ftp://', 'data:'];

const WINDOWS_DRIVE_PATH_RE = /^([A-Za-z]):[\\/](.*)$/;
const WINDOWS_UNC_PATH_RE = /^\\\\([^\\/\s:?#@]+)[\\/]([^\\/].*)$/;
const POSIX_ABSOLUTE_PATH_RE = /^\/([^/\s].*)$/;

export interface ParseOmniboxOptions {
  ctrlEnter?: boolean;
}

export function parseOmnibox(input: string, options: ParseOmniboxOptions = {}): string {
  const trimmed = input.trim();
  if (!trimmed) return 'about:blank';

  const lower = trimmed.toLowerCase();
  for (const scheme of KNOWN_SCHEMES) {
    if (lower.startsWith(scheme)) return trimmed;
  }

  const localFileUrl = localPathToFileUrl(trimmed);
  if (localFileUrl !== null) {
    return localFileUrl;
  }

  if (options.ctrlEnter && looksLikeBareSingleLabel(trimmed)) {
    return `https://www.${trimmed}.com`;
  }

  if (/\s/.test(trimmed)) {
    return SEARCH_URL_TEMPLATE + encodeURIComponent(trimmed);
  }

  if (looksLikeHost(trimmed)) {
    return 'https://' + trimmed;
  }

  return SEARCH_URL_TEMPLATE + encodeURIComponent(trimmed);
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function encodeFilePathSegments(pathPart: string, normalizeBackslashes: boolean): string {
  const normalized = normalizeBackslashes ? pathPart.replace(/\\/g, '/') : pathPart;
  return normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function canonicalizeUncHost(rawHost: string): string | null {
  if (rawHost.replace(/\./g, '') === '') return null;
  try {
    const parsed = new URL(`http://${rawHost}/`);
    if (
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.hostname;
  } catch {
    return null;
  }
}

function localPathToFileUrl(s: string): string | null {
  if (hasControlChar(s)) return null;

  const driveMatch = WINDOWS_DRIVE_PATH_RE.exec(s);
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase();
    const rest = driveMatch[2].replace(/^[\\/]+/, '');
    const encodedRest = rest ? encodeFilePathSegments(rest, true) : '';
    return `file:///${drive}:/${encodedRest}`;
  }

  const uncMatch = WINDOWS_UNC_PATH_RE.exec(s);
  if (uncMatch) {
    const host = canonicalizeUncHost(uncMatch[1]);
    if (!host) return null;
    const encodedRest = encodeFilePathSegments(uncMatch[2], true);
    return `file://${host}/${encodedRest}`;
  }

  const posixMatch = POSIX_ABSOLUTE_PATH_RE.exec(s);
  if (posixMatch) {
    const encodedRest = encodeFilePathSegments(posixMatch[1], false);
    return `file:///${encodedRest}`;
  }

  return null;
}

function hasHostPort(target: string): boolean {
  const colonIdx = target.lastIndexOf(':');
  if (colonIdx <= 0) return false;
  const host = target.slice(0, colonIdx);
  const port = target.slice(colonIdx + 1);
  return (
    (!host.includes(':') || (host.startsWith('[') && host.endsWith(']'))) &&
    /^\d{1,5}$/.test(port)
  );
}

function looksLikeHost(s: string): boolean {
  if (s.includes('\\') || hasControlChar(s)) return false;
  if (s.includes('.')) {
    if (s.replace(/\./g, '') === '') return false;
    return true;
  }
  const authEnd = s.search(/[/?#]/);
  return hasHostPort(s) || (authEnd > 0 && hasHostPort(s.slice(0, authEnd)));
}

function looksLikeBareSingleLabel(s: string): boolean {
  if (/\s/.test(s)) return false;
  if (s.includes('.') || s.includes(':') || s.includes('/')) return false;
  return /^[a-z0-9-]+$/i.test(s);
}
