import path from 'node:path';

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export function resolveOrcaImageAttachment(
  input: string,
  resolveGhostAttachmentUrl: (input: string) => { absPath: string; mimeType: string },
): { absPath: string; mimeType: string } | null {
  let resolved: { absPath: string; mimeType: string } | null = null;
  try {
    const grantResolved = resolveGhostAttachmentUrl(input);
    resolved = { absPath: grantResolved.absPath, mimeType: grantResolved.mimeType };
  } catch {
    resolved = null;
  }
  if (!resolved && typeof input === 'string' && !input.includes('\0') && path.isAbsolute(input)) {
    const mimeType = MIME_BY_EXT[path.extname(input).toLowerCase()];
    if (mimeType) {
      resolved = { absPath: input, mimeType };
    }
  }
  if (!resolved || !resolved.mimeType.startsWith('image/')) return null;
  return resolved;
}
