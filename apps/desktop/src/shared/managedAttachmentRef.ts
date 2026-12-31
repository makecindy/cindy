const RESERVED_XDT_IMAGE_HOSTS = new Set([
  'feishu-media-images',
  'feishu-media-files',
  'lizi-art-media-images',
  'lizi-confluence-attachments',
  'lizi-jira-attachments',
]);

const META_SUFFIX = '.xdt-meta.json';
const FOLDER_CONTENTS_SUFFIX = '.contents';
const CINDY_MEDIA_BLOB_RE = /^cindy-media:\/\/blobs\/([0-9a-f]{64})(\.[a-z0-9]+)$/;
const SUPPORTED_CINDY_MEDIA_BLOB_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.mp4',
  '.webm',
  '.mov',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.glb',
  '.svg',
]);
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('..') &&
    !segment.includes(':') &&
    !hasControlChars(segment)
  );
}

function isAllowedCacheFilename(filename: string): boolean {
  return (
    isSafeSegment(filename) &&
    !filename.endsWith(META_SUFFIX) &&
    !filename.endsWith(FOLDER_CONTENTS_SUFFIX)
  );
}

export function isReservedXdtImageHost(host: string): boolean {
  return RESERVED_XDT_IMAGE_HOSTS.has(host);
}

export function parseCanonicalCindyMediaBlobUrl(
  value: unknown,
): { hash: string; ext: string; url: string } | null {
  if (typeof value !== 'string') return null;
  const match = CINDY_MEDIA_BLOB_RE.exec(value);
  if (!match || !SUPPORTED_CINDY_MEDIA_BLOB_EXTS.has(match[2]!)) return null;
  return { hash: match[1]!, ext: match[2]!, url: value };
}

export function parseCanonicalSessionImageUrl(
  value: unknown,
): { sessionId: string; filename: string; url: string } | null {
  if (
    typeof value !== 'string' ||
    !value.startsWith('xdt-image://') ||
    hasControlChars(value) ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('\\')
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'xdt-image:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash ||
    value !== `xdt-image://${parsed.hostname}${parsed.pathname}`
  ) {
    return null;
  }
  let sessionId: string;
  let filename: string;
  try {
    sessionId = decodeURIComponent(parsed.hostname);
    const rawPath = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname;
    filename = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (
    !isSafeSegment(sessionId) ||
    RESERVED_XDT_IMAGE_HOSTS.has(sessionId) ||
    !isAllowedCacheFilename(filename)
  ) {
    return null;
  }
  return { sessionId, filename, url: value };
}

export function deriveLegacySessionImageUrl(
  filePath: unknown,
  allowedSessionIds: ReadonlySet<string>,
): string | undefined {
  if (
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    allowedSessionIds.size === 0 ||
    hasControlChars(filePath)
  ) {
    return undefined;
  }
  const isPosix = filePath.startsWith('/');
  const isWin = WINDOWS_DRIVE_RE.test(filePath);
  if ((!isPosix && !isWin) || filePath.endsWith('/') || filePath.endsWith('\\')) {
    return undefined;
  }
  const body = isWin ? filePath.slice(3) : filePath.slice(1);
  if (!body) return undefined;
  const segments = body.split(/[\\/]/);
  if (segments.length < 4 || segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return undefined;
  }
  const len = segments.length;
  if (segments[len - 4] !== 'cc-agent' || segments[len - 3] !== 'images') {
    return undefined;
  }
  const sessionId = segments[len - 2]!;
  const filename = segments[len - 1]!;
  if (
    !allowedSessionIds.has(sessionId) ||
    RESERVED_XDT_IMAGE_HOSTS.has(sessionId) ||
    !isSafeSegment(sessionId) ||
    !isAllowedCacheFilename(filename)
  ) {
    return undefined;
  }
  const candidate = `xdt-image://${encodeURIComponent(sessionId)}/${encodeURIComponent(filename)}`;
  return parseCanonicalSessionImageUrl(candidate)?.url;
}

export function managedFileAttachmentUrl(
  item: Record<string, unknown>,
  allowedSessionIds?: ReadonlySet<string>,
): string | undefined {
  for (const key of ['url', 'mediaId', 'mediaUrl'] as const) {
    const raw = item[key];
    const blob = parseCanonicalCindyMediaBlobUrl(raw);
    if (blob) return blob.url;
    const sessionImage = parseCanonicalSessionImageUrl(raw);
    if (sessionImage) {
      if (!allowedSessionIds || allowedSessionIds.has(sessionImage.sessionId)) {
        return sessionImage.url;
      }
    }
  }
  const blobFromPath = parseCanonicalCindyMediaBlobUrl(item.path);
  if (blobFromPath) return blobFromPath.url;
  if (allowedSessionIds && allowedSessionIds.size > 0) {
    return deriveLegacySessionImageUrl(item.path, allowedSessionIds);
  }
  return undefined;
}
