import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { isSafeGhostRelativePath } from '@cindy/plugin-protocol';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { resolveGhostContentPath } from '../cindy-brain/ghostContentTree.js';

const mime = new Map(Object.entries({
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.gif': 'image/gif', '.avif': 'image/avif', '.ico': 'image/x-icon',
}));
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
export const assetPrefix = '/__cindy/assets/';

/** One budget per local View. Reserve before allocating so parallel module loads share the limit. */
export function createPluginAssets(directory: string, root: string, entry: string, htmlBytes: number, assertCurrent: () => Promise<void>) {
  const absoluteRoot = path.join(directory, root);
  let used = htmlBytes;
  let generation = 0;
  return {
    invalidatePending() { generation++; },
    entryPath: assetPrefix + entry.slice(root.length + 1),
    async read(relative: string, request: Request): Promise<Response> {
      if (request.method !== 'GET' || !isSafeGhostRelativePath(relative) ||
          relative.split('/').some(segment => /\.$|^(?:main\.js|ghost\.json)$/i.test(segment))) return new Response(null, { status: 404 });
      const started = generation;
      const type = mime.get(path.extname(relative).toLowerCase());
      if (!type) return new Response(null, { status: 404 });
      let reserved = 0;
      try {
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
