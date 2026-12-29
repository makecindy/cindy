import path from 'node:path';

import { isSafeGhostRelativePath } from '../../../shared/ghost.js';

export const GHOST_BOOT_PATH = '/__boot__';
export const GHOST_MAIL_SDK_PATH = '/__cindy_mail__.js';
export const GHOST_BRIDGE_ERROR_PATH = '/__cindy_bridge_error__.js';

export function resolveGhostFilePath(installDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded.startsWith('/') ? decoded.slice(1) : decoded;
  if (!isSafeGhostRelativePath(relative)) return null;
  const resolved = path.resolve(installDir, relative);
  const root = path.resolve(installDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export function ghostFileMime(filePath: string): string {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

export function ghostBootHtml(entry: string): string {
  const src = `/${entry.replace(/"/g, '%22')}`;
  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https:">`,
    '</head><body>',
    `<script src="${GHOST_BRIDGE_ERROR_PATH}"></script>`,
    `<script src="${GHOST_MAIL_SDK_PATH}"></script>`,
    `<script src="${src}"></script>`,
    '</body></html>',
  ].join('');
}

export function mediaTypeForLibraryPath(relPath: string): string {
  const ext = relPath.slice(relPath.lastIndexOf('.')).toLowerCase();
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.svg': return 'image/svg+xml';
    case '.mp4': return 'video/mp4';
    case '.webm': return 'video/webm';
    case '.mov': return 'video/quicktime';
    case '.mp3': return 'audio/mpeg';
    case '.wav': return 'audio/wav';
    case '.ogg': return 'audio/ogg';
    case '.m4a': return 'audio/mp4';
    case '.pdf': return 'application/pdf';
    case '.json': return 'application/json; charset=utf-8';
    case '.txt': return 'text/plain; charset=utf-8';
    default: return 'application/octet-stream';
  }
}
