const AUTH_QUERY_PARAM_NAME_PATTERN =
  "x-amz-(?:signature|credential|security-token)|x-oss-(?:signature|security-token|credential)|x-goog-(?:signature|credential)|ossaccesskeyid|signature|sig|token|access_token|auth|api[_-]?key|apikey|secret|expires|se|sp|sv|sr";
const AUTH_QUERY_PARAM_RE = new RegExp(
  `(?:^|[?&])(?:${AUTH_QUERY_PARAM_NAME_PATTERN})=`,
  "i",
);
const AUTH_QUERY_PARAM_NAME_RE = new RegExp(
  `^(?:${AUTH_QUERY_PARAM_NAME_PATTERN})$`,
  "i",
);
const UNRESOLVED_HTML_ENTITY_RE =
  /&(?:[A-Za-z][A-Za-z0-9]{1,31};|#[0-9]+;?|#[xX][0-9a-fA-F]+;?)/;

function hasSensitiveQueryParams(rawPart: string): boolean {
  if (!rawPart) return false;
  if (AUTH_QUERY_PARAM_RE.test(`?${rawPart}`)) return true;
  for (const entry of rawPart.split("&")) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex < 0) continue;
    const rawKey = entry.slice(0, eqIndex);
    const questionIndex = rawKey.lastIndexOf("?");
    const candidates =
      questionIndex >= 0 ? [rawKey, rawKey.slice(questionIndex + 1)] : [rawKey];
    for (const candidate of candidates) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(candidate.replace(/\+/g, " "));
      } catch {
        return true;
      }
      if (AUTH_QUERY_PARAM_NAME_RE.test(decoded.trim())) return true;
    }
  }
  return false;
}

export function isPortableHttpMediaUrl(rawDestination: string): boolean {
  let target = rawDestination.trim();
  if (!target) return false;
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  if (UNRESOLVED_HTML_ENTITY_RE.test(target)) return false;
  if (!/^https?:\/\//i.test(target)) return false;
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search && hasSensitiveQueryParams(parsed.search.slice(1))) return false;
  if (parsed.hash && hasSensitiveQueryParams(parsed.hash.slice(1))) return false;
  return true;
}
