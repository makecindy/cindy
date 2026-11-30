/**
 * Shared validation and normalization for user-confirmed / allowlisted
 * third-party custom URL schemes (e.g. `eudic://`, `obsidian://`, `anki://`,
 * `things:///`, `pab://`).
 *
 * Security invariants:
 * - Hard-blocks dangerous script, local-file, network-file, OS command, and
 *   internal Cindy protocols regardless of user allowlist input.
 * - Requires hierarchical `<scheme>://` syntax with a non-empty target so
 *   single-colon opaque forms (`mailto:`, `javascript:`, `sandbox:foo`,
 *   Windows drive letters `C:\...`) are never classified as third-party schemes.
 * - Rejects embedded credentials (`username` / `password`), ASCII control
 *   characters, and URLs exceeding 8192 characters.
 */

export const CUSTOM_URL_MAX_LENGTH = 8192;
export const CUSTOM_URL_ALLOWLIST_MAX_ENTRIES = 100;

/** RFC 3986 scheme syntax with minimum length 2 (excludes single-letter Windows drives). */
export const CUSTOM_URL_SCHEME_NAME_RE = /^[a-z][a-z0-9+.-]{1,63}$/i;

const CUSTOM_URL_HIERARCHICAL_PREFIX_RE = /^([a-z][a-z0-9+.-]{1,63}):\/\//i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly reject ASCII control characters in external URLs
const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Schemes that must never be opened through the generic third-party custom URL
 * scheme flow or added to the user allowlist.
 */
export const HARD_BLOCKED_CUSTOM_URL_SCHEMES: ReadonlySet<string> = new Set([
  // Standard web / WebSocket protocols (handled by normal web link flows or disallowed)
  'http',
  'https',
  'ws',
  'wss',
  // Cindy internal & privileged protocols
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
  // Script / document / browser-internal protocols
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
  // Local & remote filesystem / file-transfer protocols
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
  // OS command / Office / shell execution protocols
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
  // Messaging / system settings protocols with dedicated security policies
  'mailto',
  'tel',
  'sms',
  'x-apple.systempreferences',
]);

export interface ParsedCustomExternalUrl {
  /** Normalized lowercase scheme without `:` or `://` (e.g. `eudic`, `pab`). */
  scheme: string;
  /** Canonical serialized URL from `new URL(raw).href`. */
  href: string;
}

export type CustomUrlSchemeValidationResult =
  | { ok: true; scheme: string }
  | { ok: false; reason: 'invalid' | 'blocked' };

/**
 * Validate and normalize a user-entered scheme name (e.g. `eudic`, `eudic://`,
 * `PAB:` -> `eudic`, `pab`). Returns `reason: 'blocked'` for hard-blocked
 * schemes so the UI can explain why the entry was refused.
 */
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

/**
 * Parse and validate a third-party custom URL scheme target.
 * Returns `null` for `http(s)`, internal Cindy schemes, hard-blocked schemes,
 * embedded credentials, control characters, empty targets, or oversized URLs.
 */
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

/**
 * Normalize a persisted allowlist into sorted, deduplicated lowercase scheme
 * names, dropping invalid or hard-blocked entries.
 */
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
