import path from 'node:path';

export class UnsupportedInboundMediaError extends Error {
  constructor(kind: 'image' | 'av') {
    super(`IM inbound ${kind} bytes do not match a supported media type`);
    this.name = 'UnsupportedInboundMediaError';
  }
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

const AV_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.amr': 'audio/amr',
  '.silk': 'audio/silk',
};

export type InboundKind =
  | { kind: 'image'; mimeType: string }
  | { kind: 'av'; mimeType: string }
  | { kind: 'file'; mimeType: string };

function normalizeMime(mime: string | null | undefined): string {
  return (mime ?? '').split(';')[0]!.trim().toLowerCase();
}

export function classifyInboundAttachment(
  mime: string | null | undefined,
  fileName: string | null | undefined,
): InboundKind {
  const normalized = normalizeMime(mime);
  if (normalized.startsWith('image/')) return { kind: 'image', mimeType: normalized };
  if (normalized.startsWith('video/') || normalized.startsWith('audio/')) {
    return { kind: 'av', mimeType: normalized };
  }
  const ext = path.extname(fileName ?? '').toLowerCase();
  const image = IMAGE_MIME_BY_EXT[ext];
  if (image) return { kind: 'image', mimeType: image };
  const av = AV_MIME_BY_EXT[ext];
  if (av) return { kind: 'av', mimeType: av };
  return { kind: 'file', mimeType: normalized || 'application/octet-stream' };
}

export function audioVideoMimeOf(
  mime: string | null | undefined,
  fileName: string | null | undefined,
): string | null {
  const classified = classifyInboundAttachment(mime, fileName);
  return classified.kind === 'av' ? classified.mimeType : null;
}
