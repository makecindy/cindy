import { normalizeGithubOrganization } from '../../shared/githubSetup.js';

export type ParsedGithubSsoHeader =
  | { kind: 'required'; url?: string; organization?: string }
  | { kind: 'partial-results'; organizations: string[] };

const SSO_PATH_RE = /^\/orgs\/([^/]+)\/sso$/;
const SAML_ORG_TEXT_RE = /The ['"]([a-zA-Z0-9-]+)['"] organization has enabled or enforced SAML SSO/i;

function parseSafeGithubSsoUrl(raw: string): { url: string; organization?: string } | null {
  try {
    const parsed = new URL(raw);
    if (parsed.origin !== 'https://github.com' || parsed.username || parsed.password) return null;
    const match = SSO_PATH_RE.exec(parsed.pathname);
    if (!match) return null;
    const organization = normalizeGithubOrganization(match[1]);
    if (!organization) return null;
    return { url: parsed.toString(), organization };
  } catch {
    return null;
  }
}

/**
 * Parse GitHub's `X-GitHub-SSO` response header without leaking arbitrary URLs.
 *
 * Examples:
 * - `required; url=https://github.com/orgs/acme/sso?authorization_request=...`
 * - `partial-results; organizations=12345,67890`
 */
export function parseGithubSsoHeader(header: string | null | undefined): ParsedGithubSsoHeader | null {
  if (typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(';').map((part) => part.trim()).filter(Boolean);
  const directive = parts[0]?.toLowerCase();
  if (directive === 'required') {
    let url: string | undefined;
    let organization: string | undefined;
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]!;
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const val = part.slice(eq + 1).trim();
      if (key === 'url') {
        const parsed = parseSafeGithubSsoUrl(val);
        if (parsed) {
          url = parsed.url;
          organization = parsed.organization;
        }
      }
    }
    return {
      kind: 'required',
      ...(url ? { url } : {}),
      ...(organization ? { organization } : {}),
    };
  }
  if (directive === 'partial-results') {
    const organizations: string[] = [];
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]!;
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      if (key !== 'organizations') continue;
      for (const item of part.slice(eq + 1).split(',')) {
        const clean = item.trim();
        if (clean) organizations.push(clean);
      }
    }
    return { kind: 'partial-results', organizations };
  }
  return null;
}

export function isGraphqlSamlSsoErrorEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const err = entry as { type?: unknown; message?: unknown };
  const message = typeof err.message === 'string' ? err.message : '';
  return (
    /organization SAML enforcement|enabled or enforced SAML SSO/i.test(message)
    && (err.type === undefined || String(err.type).toUpperCase() === 'FORBIDDEN')
  );
}

/**
 * Detect SAML SSO enforcement in a GitHub GraphQL HTTP 200 payload (`errors` array) when no
 * usable partial `data` was returned (partial multi-PR batches handle per-item errors individually).
 * Returns the organization login when present, or `''` if enforced without a named org.
 */
export function extractGraphqlSamlSsoOrganization(data: unknown): string | null {
  if (!data || typeof data !== 'object' || !Array.isArray((data as { errors?: unknown }).errors)) {
    return null;
  }
  const bodyData = (data as { data?: unknown }).data;
  if (
    bodyData &&
    typeof bodyData === 'object' &&
    !Array.isArray(bodyData) &&
    Object.values(bodyData as Record<string, unknown>).some((value) => value !== null && value !== undefined)
  ) {
    return null;
  }
  const errors = (data as { errors: unknown[] }).errors;
  if (!errors.length || !errors.every(isGraphqlSamlSsoErrorEntry)) return null;
  for (const entry of errors) {
    const message = typeof (entry as { message?: unknown }).message === 'string'
      ? (entry as { message: string }).message
      : '';
    const orgMatch = SAML_ORG_TEXT_RE.exec(message);
    const organization = normalizeGithubOrganization(orgMatch?.[1]);
    if (organization) return organization;
  }
  return '';
}
