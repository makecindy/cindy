const MAX_NAME_UNITS = 120;
const MAX_NAME_BYTES = 255;
const MAX_EXTENSION_BYTES = 16;
const FILE_EXTENSION = /(?:\.tar)?\.[A-Za-z0-9_-]{1,16}$/i;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function cleanAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned || 'attachment';
}

function takeWithinLimits(parts: Iterable<string | Intl.SegmentData>, maxChars: number, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const item of parts) {
    const part = typeof item === 'string' ? item : item.segment;
    const partBytes = Buffer.byteLength(part);
    if (out.length + part.length > maxChars || bytes + partBytes > maxBytes) break;
    out += part;
    bytes += partBytes;
  }
  return out.replace(/[.\s]+$/, '');
}

export function truncateAttachmentFileName(name: string, maxChars: number, maxBytes: number): string {
  if (name.length <= maxChars && Buffer.byteLength(name) <= maxBytes) return name;
  const match = FILE_EXTENSION.exec(name);
  const extension = match && match.index > 0 && match[0].length < Math.min(maxChars, maxBytes) ? match[0] : '';
  const stem = extension ? name.slice(0, name.length - extension.length) : name.replaceAll('.', '_');
  const charBudget = maxChars - extension.length;
  const byteBudget = maxBytes - extension.length;
  return `${takeWithinLimits(GRAPHEME_SEGMENTER.segment(stem), charBudget, byteBudget) || takeWithinLimits(stem, charBudget, byteBudget)}${extension}`;
}

export function foregroundAttachmentName(name: string): string {
  return cleanAttachmentName(name).slice(0, MAX_NAME_UNITS);
}

export function safeAttachmentFileName(name: string): string {
  const cleaned = cleanAttachmentName(name);
  if (cleaned.length <= MAX_NAME_UNITS && Buffer.byteLength(cleaned) <= MAX_NAME_BYTES) return cleaned;

  const dot = cleaned.lastIndexOf('.');
  const suffix = dot > 0 ? cleaned.slice(dot) : '';
  const extension = Buffer.byteLength(suffix) <= MAX_EXTENSION_BYTES ? suffix : '';
  const stem = extension ? cleaned.slice(0, dot) : cleaned.replaceAll('.', '_');
  return takeWithinLimits(stem, MAX_NAME_UNITS - extension.length, MAX_NAME_BYTES - Buffer.byteLength(extension)) + extension;
}
