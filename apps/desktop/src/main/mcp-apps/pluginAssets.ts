import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { resolveGhostContentPath } from '../cindy-brain/ghostContentTree.js';

const mime = new Map(Object.entries({
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.gif': 'image/gif', '.avif': 'image/avif', '.ico': 'image/x-icon',
}));
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
export const assetPrefix = '/__cindy/assets/';

function decodeAssetPath(pathname: string): string | undefined {
  // A percent-encoded UTF-8 scalar uses at most 12 characters.
  if (pathname.length > 256 * 12) return;
  const segments = pathname.split('/').map(segment => decodeURIComponent(segment));
  for (const segment of segments) {
    if (segment.length > 64 || !/^[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd} ._-]*$/u.test(segment) ||
        /[. ]$|\p{Default_Ignorable_Code_Point}/u.test(segment)) return;
    // Compare reserved names conservatively. Always look up the original spelling
    // so filesystems that distinguish NFC and NFD can serve two distinct files.
    const name = segment.normalize('NFKC').toUpperCase();
    if (/^(?:MAIN\.JS|GHOST\.JSON)$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/.test(name)) return;
  }
  const relative = segments.join('/');
  return relative.length <= 256 ? relative : undefined;
}

/** One budget per local View. Reserve before allocating so parallel module loads share the limit. */
export function createPluginAssets(directory: string, root: string, entry: string, htmlBytes: number, assertCurrent: () => Promise<void>) {
  const absoluteRoot = path.join(directory, root);
  let used = htmlBytes;
  let generation = 0;
  return {
    invalidatePending() { generation++; },
    entryPath: assetPrefix + entry.slice(root.length + 1),
    async read(pathname: string, request: Request): Promise<Response> {
      if (request.method !== 'GET') return new Response(null, { status: 404 });
      const started = generation;
      let reserved = 0;
      try {
        const relative = decodeAssetPath(pathname);
        if (!relative) return new Response(null, { status: 404 });
        const type = mime.get(path.extname(relative).toLowerCase());
        if (!type) return new Response(null, { status: 404 });
        await assertCurrent();
        const file = await resolveGhostContentPath(directory, root + '/' + relative, { expect: 'file', label: 'plugin asset' });
        if (path.relative(absoluteRoot, await realpath(absoluteRoot)) !== '') return new Response(null, { status: 404 });
        const size = (await lstat(file)).size;
        if (size > MAX_FILE_BYTES || size > MAX_PAGE_BYTES - used) return new Response('MCP_APP_ASSET_TOO_LARGE', { status: 413 });
        used += size;
        reserved = size;
        const bytes = await readBoundedFileNoFollow(file, size, { containWithin: absoluteRoot, rejectHardLinks: true, nonBlocking: true });
        await assertCurrent();
        if (!bytes || bytes.length !== size || generation !== started || request.signal.aborted) return new Response(null, { status: 404 });
        const response = new Response(new Uint8Array(bytes), {
          headers: {
            'Content-Type': type,
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
          },
        });
        reserved = 0;
        return response;
      } catch {
        return new Response(null, { status: 404 });
      } finally { used -= reserved; }
    },
  };
}
