const SEARCH_URL_TEMPLATE = 'https://www.google.com/search?q=';

const KNOWN_SCHEMES = ['http://', 'https://', 'about:', 'file://', 'ftp://', 'data:'];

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

function looksLikeHost(s: string): boolean {
  if (s.includes('.')) {
    if (s.replace(/\./g, '') === '') return false;
    return true;
  }
  const colonIdx = s.indexOf(':');
  if (colonIdx > 0) {
    const host = s.slice(0, colonIdx);
    const port = s.slice(colonIdx + 1);
    if (host && /^\d{1,5}$/.test(port)) return true;
  }
  return false;
}

function looksLikeBareSingleLabel(s: string): boolean {
  if (/\s/.test(s)) return false;
  if (s.includes('.') || s.includes(':') || s.includes('/')) return false;
  return /^[a-z0-9-]+$/i.test(s);
}
