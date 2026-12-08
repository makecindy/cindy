export const CUSTOM_URL_MAX_LENGTH = 8192;
export const CUSTOM_URL_ALLOWLIST_MAX_ENTRIES = 100;

export const CUSTOM_URL_SCHEME_NAME_RE = /^[a-z][a-z0-9+.-]{1,63}$/i;

const CUSTOM_URL_HIERARCHICAL_PREFIX_RE = /^([a-z][a-z0-9+.-]{1,63}):\/\//i;
const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const HARD_BLOCKED_CUSTOM_URL_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'ws',
  'wss',
  'cindy',
  'xdt-maker',
  'cindy-media',
  'cindy-remote-media',
  'cindy-ghost',
  'xdt-image',
  'xdt-video',
  'xdt-audio',
  'xdt-file',
  'sandbox',
  'javascript',
  'data',
  'vbscript',
  'blob',
  'about',
  'view-source',
  'jscript',
  'livescript',
  'mocha',
  'mhtml',
  'jar',
  'chrome',
  'chrome-extension',
  'edge',
  'electron',
  'devtools',
  'file',
  'filesystem',
  'smb',
  'cifs',
  'nfs',
  'afp',
  'ftp',
  'ftps',
  'sftp',
  'dav',
  'webdav',
  'ms-msdt',
  'ms-officecmd',
  'ms-word',
  'ms-excel',
  'ms-powerpoint',
  'ms-visio',
  'ms-project',
  'ms-access',
  'ms-publisher',
  'search-ms',
  'search',
  'shell',
  'cmd',
  'powershell',
  'pwsh',
  'wsh',
  'hta',
  'mailto',
  'tel',
  'sms',
  'x-apple.systempreferences',
]);

export interface ParsedCustomExternalUrl {
  scheme: string;
  href: string;
}

export type CustomUrlSchemeValidationResult =
  | { ok: true; scheme: string }
  | { ok: false; reason: 'invalid' | 'blocked' };

export function validateCustomUrlSchemeInput(input: string): CustomUrlSchemeValidationResult {
  if (typeof input !== 'string') return { ok: false, reason: 'invalid' };
  const stripped = input
    .trim()
    .replace(/:\/\/$/, '')
    .replace(/:$/, '')
    .toLowerCase();
  if (!CUSTOM_URL_SCHEME_NAME_RE.test(stripped)) {
    return { ok: false, reason: 'invalid' };
  }
  if (HARD_BLOCKED_CUSTOM_URL_SCHEMES.has(stripped)) {
    return { ok: false, reason: 'blocked' };
  }
  return { ok: true, scheme: stripped };
}

export function normalizeCustomUrlSchemeInput(input: string): string | null {
  const result = validateCustomUrlSchemeInput(input);
  return result.ok ? result.scheme : null;
}

export function isHardBlockedCustomUrlScheme(scheme: string): boolean {
  const normalized = scheme.trim().replace(/:\/\/$/, '').replace(/:$/, '').toLowerCase();
  return HARD_BLOCKED_CUSTOM_URL_SCHEMES.has(normalized);
}

export function parseCustomExternalUrl(raw: string): ParsedCustomExternalUrl | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > CUSTOM_URL_MAX_LENGTH) return null;
  if (ASCII_CONTROL_CHAR_RE.test(trimmed)) return null;

  const prefix = CUSTOM_URL_HIERARCHICAL_PREFIX_RE.exec(trimmed);
  if (!prefix) return null;

  const scheme = prefix[1].toLowerCase();
  if (HARD_BLOCKED_CUSTOM_URL_SCHEMES.has(scheme)) return null;

  const rest = trimmed.slice(prefix[0].length);
  if (!rest.trim()) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== `${scheme}:`) return null;
  if (parsed.username || parsed.password) return null;

  return { scheme, href: parsed.href };
}

export function normalizeCustomUrlSchemeAllowlist(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const scheme = normalizeCustomUrlSchemeInput(item);
    if (scheme) {
      unique.add(scheme);
      if (unique.size >= CUSTOM_URL_ALLOWLIST_MAX_ENTRIES) break;
    }
  }
  return [...unique].sort();
}
