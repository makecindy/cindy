const MAX_NAME_UNITS = 120;
const MAX_NAME_BYTES = 255;
const MAX_EXTENSION_BYTES = 16;

function cleanAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned || 'attachment';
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
  let bytes = Buffer.byteLength(extension);
  let prefix = '';
  for (const char of stem) {
    bytes += Buffer.byteLength(char);
    if (bytes > MAX_NAME_BYTES || prefix.length + char.length + extension.length > MAX_NAME_UNITS) break;
    prefix += char;
  }
  return prefix.replace(/[.\s]+$/, '') + extension;
}
