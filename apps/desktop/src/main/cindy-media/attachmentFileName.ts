import path from 'node:path';

export function sanitizeBaseName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
}

export function shortenKeepExt(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const truncate = (text: string, budget: number) => {
    let result = '';
    for (const character of text) {
      const bytes = Buffer.byteLength(character, 'utf8');
      if (bytes > budget) break;
      result += character;
      budget -= bytes;
    }
    return result;
  };
  const ext = path.extname(name);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext.length > 1 && extBytes <= 16) {
    return truncate(name.slice(0, -ext.length), maxBytes - extBytes) + ext;
  }
  return truncate(name, maxBytes);
}

export const stagedAttachmentName = (suggestedName: string): string =>
  shortenKeepExt(sanitizeBaseName(path.basename(suggestedName)) || 'attachment', 80);
