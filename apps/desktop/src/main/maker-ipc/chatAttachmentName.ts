const MAX_NAME_CODE_UNITS = 120;
const MAX_NAME_BYTES = 255;

export function safeAttachmentFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!cleaned) return 'attachment';
  if (cleaned.length <= MAX_NAME_CODE_UNITS && Buffer.byteLength(cleaned) <= MAX_NAME_BYTES) return cleaned;

  const dot = cleaned.lastIndexOf('.');
  const extension = dot < 0 ? '' : cleaned.slice(dot);
  const stem = dot < 0 ? cleaned : cleaned.slice(0, dot);
  let bytes = Buffer.byteLength(extension);
  let prefix = '';
  for (const char of stem) {
    bytes += Buffer.byteLength(char);
    if (prefix.length + char.length + extension.length > MAX_NAME_CODE_UNITS || bytes > MAX_NAME_BYTES) break;
    prefix += char;
  }
  return prefix ? prefix.trimEnd() + extension : 'attachment';
}
