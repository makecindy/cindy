const MAX_PERSISTED_FAVICON_URL_BYTES = 2 * 1024;
const MAX_PERSISTED_DATA_FAVICON_BYTES = 2 * 1024;
const PERSISTABLE_PROTOCOLS = new Set(['http:', 'https:']);

export function normalizePersistableFavicon(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const bytes = new TextEncoder().encode(url.href).byteLength;
  if (url.protocol === 'data:') {
    if (bytes > MAX_PERSISTED_DATA_FAVICON_BYTES) return null;
    return url.href;
  }
  if (!PERSISTABLE_PROTOCOLS.has(url.protocol)) return null;
  if (bytes > MAX_PERSISTED_FAVICON_URL_BYTES) return null;
  return url.href;
}

export function selectPersistableFavicon(candidates: string[]): string | null {
  let sawNonEmptyCandidate = false;
  for (const candidate of candidates) {
    const normalized = normalizePersistableFavicon(candidate);
    if (normalized) return normalized;
    if (candidate.trim()) sawNonEmptyCandidate = true;
  }
  return sawNonEmptyCandidate ? null : '';
}
