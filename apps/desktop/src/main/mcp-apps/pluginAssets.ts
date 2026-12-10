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

export function decodeAssetPath(pathname: string): string | undefined {
  if (pathname.length > 256 * 12) return;
  const segments = pathname.split('/').map(segment => decodeURIComponent(segment));
  for (const segment of segments) {
    if (segment.length > 64 || !/^[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd} ._-]*$/u.test(segment) ||
        /[. ]$|\p{Default_Ignorable_Code_Point}/u.test(segment)) return;
    const name = segment.normalize('NFKC').toUpperCase();
    if (/^(?:MAIN\.JS|GHOST\.JSON)$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/.test(name)) return;
  }
  const relative = segments.join('/');
  return relative.length <= 256 ? relative : undefined;
}

export function pluginAssetType(relative: string): string | undefined {
  return mime.get(path.extname(relative).toLowerCase());
}

export function pluginAssetSource(directory: string, root: string) {
  const installParent = path.dirname(directory);
  const packageRoot = path.basename(directory) + '/' + root;
  const expectedRoot = realpath(installParent).then(parent => path.join(parent, packageRoot), () => undefined);
  return {
    async resolve(relative: string, expect: 'directory' | 'file') {
      const anchor = await expectedRoot;
      if (!anchor) throw new Error('MCP_APP_ASSET_UNAVAILABLE');
      const file = await resolveGhostContentPath(installParent, relative ? packageRoot + '/' + relative : packageRoot,
        { expect, label: 'plugin asset' });
      if (path.relative(anchor, await realpath(path.join(directory, root))) !== '')
        throw new Error('MCP_APP_ASSET_UNAVAILABLE');
      return { file, anchor };
    },
  };
}

export function createPluginAssets(directory: string, root: string, entry: string, htmlBytes: number, assertCurrent: () => Promise<void>) {
  const source = pluginAssetSource(directory, root);
  return createPageAssets(assetPrefix + entry.slice(root.length + 1), htmlBytes, assertCurrent, async (relative, reserve) => {
    const { file, anchor } = await source.resolve(relative, 'file');
    const size = (await lstat(file)).size;
    reserve(size);
    return readBoundedFileNoFollow(file, size, { containWithin: anchor, rejectHardLinks: true, nonBlocking: true });
  });
}

export function createPageAssets(entryPath: string, htmlBytes: number, assertCurrent: () => void | Promise<void>,
  read: (relative: string, reserve: (size: number) => void) => Uint8Array | undefined | null | Promise<Uint8Array | undefined | null>) {
  let used = htmlBytes;
  let generation = 0;
  const tooLarge = new Error('MCP_APP_ASSET_TOO_LARGE');
  return {
    invalidatePending() { generation++; },
    entryPath,
    async read(pathname: string, request: Request): Promise<Response> {
      if (request.method !== 'GET') return new Response(null, { status: 404 });
      const started = generation;
      let reserved = 0;
      try {
        const relative = decodeAssetPath(pathname);
        if (!relative) return new Response(null, { status: 404 });
        const type = pluginAssetType(relative);
        if (!type) return new Response(null, { status: 404 });
        await assertCurrent();
        const bytes = await read(relative, size => {
          if (size > MAX_FILE_BYTES || size > MAX_PAGE_BYTES - used) throw tooLarge;
          used += size;
          reserved = size;
        });
        await assertCurrent();
        if (!bytes || bytes.length !== reserved || generation !== started || request.signal.aborted) return new Response(null, { status: 404 });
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
      } catch (error) {
        if (error === tooLarge) return new Response(tooLarge.message, { status: 413 });
        return new Response(null, { status: 404 });
      } finally { used -= reserved; }
    },
  };
}
